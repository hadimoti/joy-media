import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { describe, expect, it, vi } from 'vitest';
import {
  listMachineErrorCodes,
  machineExitCode,
  runMachineCommand,
  signalMachineCommand,
} from './machine-command.js';
import { emitStructuredCliValue } from './utils/logger.js';
import type { ParsedCommandLine } from './utils/flags.js';
import { CommandFailure } from './utils/project-loader.js';
import { runCli } from './cli.js';
import machineSchema from './cli-machine-v1.schema.json' with { type: 'json' };

// ESLint is a workspace dev dependency and already brings Ajv 6. This schema
// uses draft-07 keywords plus $defs pointers and $ref siblings. The latter are
// enabled with extendRefs; meta-schema validation is deliberately disabled.
const requireFromHere = createRequire(import.meta.url);
const requireFromEslint = createRequire(requireFromHere.resolve('eslint/package.json'));
const Ajv = requireFromEslint('ajv') as new (options: {
  allErrors: boolean;
  validateSchema: boolean;
  extendRefs: boolean;
}) => {
  compile(schema: unknown): ((data: unknown) => boolean) & { errors?: unknown };
};
const validateMachineFrame = new Ajv({
  allErrors: true,
  validateSchema: false,
  extendRefs: true,
}).compile(machineSchema);

function syntheticCreateProjectId(requestKey: string): string {
  return (
    'project-' +
    createHash('sha256')
      .update('joy-cli-folder-create-v1\0')
      .update(requestKey)
      .digest('hex')
      .slice(0, 32)
  );
}

const folderCodes = [
  'PROJECT_FOLDER_INVALID_INPUT',
  'PROJECT_FOLDER_EXISTS',
  'PROJECT_FOLDER_MISSING',
  'PROJECT_FOLDER_WRONG_PROJECT',
  'PROJECT_FOLDER_DAMAGED',
  'PROJECT_FOLDER_BUSY',
  'PROJECT_FOLDER_CHANGED',
  'PROJECT_FOLDER_UNSAFE_PATH',
  'PROJECT_FOLDER_READ_ONLY',
  'PROJECT_FOLDER_CLOSED',
  'PROJECT_FOLDER_UNSUPPORTED',
  'PROJECT_FOLDER_RECOVERY',
  'PROJECT_FOLDER_IO',
  'PROJECT_FOLDER_CATALOG_UNREADABLE',
  'PROJECT_FOLDER_BINDING_UNVERIFIED',
];

async function machineFailure(code: string) {
  const output: string[] = [];
  const write = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
    output.push(String(chunk));
    return true;
  });
  try {
    const parsed = {
      values: { format: 'json', 'request-id': 'test-request' },
      positionals: ['project', 'show'],
      help: false,
      version: false,
      error: undefined,
    } satisfies ParsedCommandLine;
    const exitCode = await runMachineCommand(parsed, ['project'], async () => {
      emitStructuredCliValue({
        kind: 'error',
        code,
        message: 'C:\\private\\CANARY_SECRET',
        path: 'CANARY_PATH',
      });
      return 1;
    });
    expect(exitCode).toBe(1);
    const text = output.join('');
    expect(text).not.toContain('CANARY');
    return JSON.parse(text);
  } finally {
    write.mockRestore();
  }
}

async function captureCommand(run: () => Promise<number>) {
  const chunks: string[] = [];
  const diagnostics: string[] = [];
  const stdout = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
    chunks.push(String(chunk));
    return true;
  });
  const stderr = vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
    diagnostics.push(String(chunk));
    return true;
  });
  try {
    const exitCode = await run();
    const text = chunks.join('');
    return {
      exitCode,
      text,
      diagnostics: diagnostics.join(''),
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

it.each([
  'PROJECT_INTERCHANGE_OUTPUT_UNSAFE',
  'PROJECT_INTERCHANGE_OUTPUT_EXISTS',
  'PROJECT_INTERCHANGE_WRITE_FAILED',
  'PROJECT_INTERCHANGE_FOLDER_REQUIRED',
  'PROJECT_INTERCHANGE_STALE',
  'PROJECT_INTERCHANGE_MEDIA_UNAVAILABLE',
  'PROJECT_INTERCHANGE_MEDIA_TYPE',
  'PROJECT_INTERCHANGE_SPACE',
  'PROJECT_INTERCHANGE_LIMIT',
  'PROJECT_INTERCHANGE_INPUT_INVALID',
  'PROJECT_INTERCHANGE_UNAVAILABLE',
  'PROJECT_INTERCHANGE_UNSUPPORTED',
])('emits a fixed, actionable interchange receipt for %s without private paths', async (code) => {
  const parsed = {
    values: { format: 'json', project: 'synthetic-project' },
    positionals: ['project', 'interchange', 'otio-export'],
    help: false,
    version: false,
    error: undefined,
  } satisfies ParsedCommandLine;
  const { exitCode, text, frames } = await captureCommand(() =>
    runMachineCommand(parsed, ['project'], async () => {
      emitStructuredCliValue({
        type: 'error',
        code,
        message: 'C:\\private\\CANARY_SECRET',
        path: 'CANARY_PATH',
      });
      return 1;
    }),
  );
  expect(exitCode).toBe(1);
  expect(text).not.toContain('CANARY');
  expect(frames.at(-1)).toMatchObject({
    ok: false,
    error: { code, remediation: expect.any(String) },
  });
  expect(validateMachineFrame(frames.at(-1))).toBe(true);
});

it.each([
  ['json', 'PROJECT_CREATE_CONFLICT'],
  ['ndjson', 'PROJECT_CREATE_CONFLICT'],
  ['json', 'PROJECT_FOLDER_ROOT_UNAVAILABLE'],
  ['ndjson', 'PROJECT_FOLDER_ROOT_UNAVAILABLE'],
  ['json', 'PROJECT_CREATE_FAILED'],
  ['ndjson', 'PROJECT_CREATE_FAILED'],
] as const)('preserves a safe %s envelope for %s', async (format, code) => {
  const parsed = {
    values: { format, 'idempotency-key': 'synthetic-key' },
    positionals: ['project', 'create', 'Synthetic'],
    help: false,
    version: false,
    error: undefined,
  } satisfies ParsedCommandLine;
  const { exitCode, text, frames } = await captureCommand(() =>
    runMachineCommand(parsed, ['project'], async () => {
      emitStructuredCliValue({ type: 'error', code, message: 'CANARY_PRIVATE_DETAIL' });
      return 1;
    }),
  );
  expect(exitCode).toBe(1);
  expect(text).not.toContain('CANARY_PRIVATE_DETAIL');
  expect(frames.at(-1)).toMatchObject({ ok: false, error: { code, retryable: false } });
  expect(validateMachineFrame(frames.at(-1))).toBe(true);
});

describe('folder failures in machine envelopes', () => {
  it.each(['json', 'ndjson'] as const)(
    'keeps the exact generated create recovery key in a schema-valid %s failure',
    async (format) => {
      const requestKey = '12345678-1234-4abc-8def-1234567890ab';
      const parsed = {
        values: { format, diagnostics: true, 'request-id': 'synthetic-create' },
        positionals: ['project', 'create', 'Synthetic'],
        help: false,
        version: false,
        error: undefined,
      } satisfies ParsedCommandLine;
      let calls = 0;
      const { exitCode, text, diagnostics, frames } = await captureCommand(() =>
        runMachineCommand(parsed, ['project'], async () => {
          calls += 1;
          emitStructuredCliValue({
            type: 'error',
            code: 'PROJECT_CREATE_OUTCOME_UNKNOWN',
            message: 'CANARY_PRIVATE_MESSAGE',
            path: 'CANARY_PRIVATE_PATH',
            projectId: syntheticCreateProjectId(requestKey),
            requestKey,
          });
          return 1;
        }),
      );
      expect(calls).toBe(1);
      expect(exitCode).toBe(1);
      expect(text).not.toContain('CANARY_PRIVATE');
      expect(diagnostics).toBe('JOY synthetic-create: PROJECT_CREATE_OUTCOME_UNKNOWN\n');
      expect(diagnostics).not.toContain(requestKey);
      expect(frames).toHaveLength(format === 'ndjson' ? 2 : 1);
      for (const frame of frames)
        expect(validateMachineFrame(frame), JSON.stringify(validateMachineFrame.errors)).toBe(true);
      if (format === 'ndjson') expect(frames[0]).toMatchObject({ type: 'started', sequence: 1 });
      const terminal = frames.at(-1);
      expect(terminal).toMatchObject({
        schemaVersion: 1,
        requestId: 'synthetic-create',
        command: 'project create',
        projectId: syntheticCreateProjectId(requestKey),
        ok: false,
        exitCode: 1,
        warnings: [],
        error: {
          code: 'PROJECT_CREATE_OUTCOME_UNKNOWN',
          retryable: false,
          requestKey,
          remediation: expect.stringContaining('--idempotency-key'),
        },
        ...(format === 'ndjson' ? { type: 'failed', sequence: 2 } : {}),
      });
      expect(
        validateMachineFrame({ ...terminal, error: { ...terminal.error, requestKey: 42 } }),
      ).toBe(false);
      expect(
        validateMachineFrame({
          ...terminal,
          error: { ...terminal.error, requestKey: 'x'.repeat(257) },
        }),
      ).toBe(false);
      expect(validateMachineFrame({ ...terminal, ok: true })).toBe(false);
      const previousError = { ...terminal.error };
      delete previousError.requestKey;
      expect(validateMachineFrame({ ...terminal, error: previousError })).toBe(true);
    },
  );

  it.each(['json', 'ndjson'] as const)(
    'preserves a caller-provided create key exactly in %s',
    async (format) => {
      const requestKey = '  synthetic key / با فاصله  ';
      const parsed = {
        values: { format, 'idempotency-key': requestKey },
        positionals: ['project', 'create', 'Synthetic'],
        help: false,
        version: false,
        error: undefined,
      } satisfies ParsedCommandLine;
      const { frames } = await captureCommand(() =>
        runMachineCommand(parsed, ['project'], async () => {
          emitStructuredCliValue({
            type: 'error',
            code: 'PROJECT_CREATE_OUTCOME_UNKNOWN',
            projectId: syntheticCreateProjectId(requestKey),
            requestKey,
          });
          return 1;
        }),
      );
      expect(frames.at(-1).error.requestKey).toBe(requestKey);
      for (const frame of frames)
        expect(validateMachineFrame(frame), JSON.stringify(validateMachineFrame.errors)).toBe(true);
    },
  );

  it.each([
    ['json', 'SIGINT', 130],
    ['ndjson', 'SIGINT', 130],
    ['json', 'SIGTERM', 143],
    ['ndjson', 'SIGTERM', 143],
  ] as const)(
    'preserves native create identity after %s cancellation (%s)',
    async (format, signal, signalExitCode) => {
      const requestKey = 'synthetic-native-key';
      const projectId =
        'project-' +
        createHash('sha256')
          .update('joy-cli-native-create-v1\0')
          .update(requestKey)
          .digest('hex')
          .slice(0, 32);
      const parsed = {
        values: { format, native: true, 'idempotency-key': requestKey },
        positionals: ['project', 'create', 'Synthetic'],
        help: false,
        version: false,
        error: undefined,
      } satisfies ParsedCommandLine;
      const { exitCode, frames } = await captureCommand(() =>
        runMachineCommand(parsed, ['project'], async () => {
          expect(signalMachineCommand(signal)).toBe(true);
          emitStructuredCliValue({
            type: 'error',
            code: 'PROJECT_CREATE_OUTCOME_UNKNOWN',
            projectId,
            requestKey,
          });
          return 1;
        }),
      );
      expect(exitCode).toBe(signalExitCode);
      expect(frames.at(-1)).toMatchObject({
        ok: false,
        exitCode: signalExitCode,
        projectId,
        error: { code: 'CANCELLED', retryable: false, requestKey },
        ...(format === 'ndjson' ? { type: 'cancelled', sequence: 2 } : {}),
      });
      for (const frame of frames)
        expect(validateMachineFrame(frame), JSON.stringify(validateMachineFrame.errors)).toBe(true);
    },
  );

  it.each(['json', 'ndjson'] as const)(
    'does not forward recovery fields for a different create failure in %s',
    async (format) => {
      const parsed = {
        values: { format },
        positionals: ['project', 'create', 'Synthetic'],
        help: false,
        version: false,
        error: undefined,
      } satisfies ParsedCommandLine;
      const { text, frames } = await captureCommand(() =>
        runMachineCommand(parsed, ['project'], async () => {
          emitStructuredCliValue({
            type: 'error',
            code: 'PROJECT_FOLDER_CHANGED',
            message: 'CANARY_PRIVATE_MESSAGE',
            requestKey: 'CANARY_PRIVATE_KEY',
          });
          return 1;
        }),
      );
      expect(text).not.toContain('CANARY_PRIVATE');
      expect(frames.at(-1).error).toMatchObject({ code: 'PROJECT_FOLDER_CHANGED' });
      expect(frames.at(-1).error).not.toHaveProperty('requestKey');
    },
  );

  it.each([
    ['json', 'SIGINT', 130],
    ['ndjson', 'SIGINT', 130],
    ['json', 'SIGTERM', 143],
    ['ndjson', 'SIGTERM', 143],
  ] as const)(
    'retains a create recovery key after %s cancellation (%s)',
    async (format, signal, signalExitCode) => {
      const requestKey = '12345678-1234-4abc-8def-1234567890ab';
      const parsed = {
        values: { format },
        positionals: ['project', 'create', 'Synthetic'],
        help: false,
        version: false,
        error: undefined,
      } satisfies ParsedCommandLine;
      const { exitCode, frames } = await captureCommand(() =>
        runMachineCommand(parsed, ['project'], async () => {
          expect(signalMachineCommand(signal)).toBe(true);
          emitStructuredCliValue({
            type: 'error',
            code: 'PROJECT_CREATE_OUTCOME_UNKNOWN',
            projectId: syntheticCreateProjectId(requestKey),
            requestKey,
          });
          return 1;
        }),
      );
      expect(exitCode).toBe(signalExitCode);
      expect(frames.at(-1)).toMatchObject({
        ok: false,
        exitCode: signalExitCode,
        projectId: syntheticCreateProjectId(requestKey),
        error: {
          code: 'CANCELLED',
          retryable: false,
          requestKey,
          remediation: expect.stringContaining('--idempotency-key'),
        },
        ...(format === 'ndjson' ? { type: 'cancelled', sequence: 2 } : {}),
      });
      for (const frame of frames)
        expect(validateMachineFrame(frame), JSON.stringify(validateMachineFrame.errors)).toBe(true);
    },
  );

  it.each([
    ['wrong route', 'show', '12345678-1234-4abc-8def-1234567890ab', undefined, true],
    ['untrusted generated value', 'create', 'CANARY_PRIVATE_KEY', undefined, true],
    ['mismatched caller key', 'create', 'CANARY_PRIVATE_KEY', 'different-key', true],
    ['mismatched project', 'create', '12345678-1234-4abc-8def-1234567890ab', undefined, false],
    ['oversized key', 'create', 'x'.repeat(257), 'x'.repeat(257), true],
  ] as const)(
    'does not expose an invalid recovery key (%s)',
    async (_label, action, requestKey, suppliedKey, matchingProject) => {
      const parsed = {
        values: {
          format: 'json',
          ...(suppliedKey === undefined ? {} : { 'idempotency-key': suppliedKey }),
        },
        positionals: ['project', action],
        help: false,
        version: false,
        error: undefined,
      } satisfies ParsedCommandLine;
      const { text, frames } = await captureCommand(() =>
        runMachineCommand(parsed, ['project'], async () => {
          emitStructuredCliValue({
            type: 'error',
            code: 'PROJECT_CREATE_OUTCOME_UNKNOWN',
            message: 'CANARY_PRIVATE_MESSAGE',
            projectId: matchingProject ? syntheticCreateProjectId(requestKey) : 'project-other',
            requestKey,
          });
          return 1;
        }),
      );
      expect(text).not.toContain('CANARY_PRIVATE');
      expect(frames.at(-1).error).not.toHaveProperty('requestKey');
      expect(validateMachineFrame(frames.at(-1)), JSON.stringify(validateMachineFrame.errors)).toBe(
        true,
      );
    },
  );

  it.each([
    ['legacy JSON', ['--json'], false, false],
    ['JSON envelope', ['--format', 'json'], true, false],
    ['NDJSON envelope', ['--format', 'ndjson'], true, true],
    ['revision-selected envelope', ['--json', '--expected-revision', 'revision-1'], true, false],
  ] as const)(
    'reports a track color folder refusal with %s',
    async (_label, options, machine, streaming) => {
      const { exitCode, frames } = await captureCommand(() =>
        runCli([
          'edit',
          'prepare',
          'timeline.setTrackLabelColor',
          'track-1',
          'forest',
          '--project-folder',
          'synthetic.joyproj',
          ...options,
        ]),
      );
      expect(exitCode).toBe(1);
      if (!machine) {
        expect(frames).toEqual([
          {
            type: 'error',
            code: 'PROJECT_FOLDER_REQUIRED',
            message:
              'Track label edits require a catalog-bound project folder selected with --project.',
          },
        ]);
      } else {
        expect(frames).toHaveLength(streaming ? 2 : 1);
        if (streaming) expect(frames[0]).toMatchObject({ type: 'started', sequence: 1 });
        expect(frames.at(-1)).toMatchObject({
          schemaVersion: 1,
          command: 'edit prepare',
          ok: false,
          exitCode: 1,
          error: {
            code: 'PROJECT_FOLDER_REQUIRED',
            retryable: false,
            remediation: 'Select a catalog-bound project folder with --project.',
          },
          ...(streaming ? { type: 'failed', sequence: 2 } : {}),
        });
      }
    },
  );

  it.each([
    [['project', 'duplicate', 'source', 'Copy'], false],
    [['project', 'trash', 'source', '--expected-generation', '0'], false],
    [['project', 'restore', 'source', '--expected-generation', '0'], false],
    [['edit', 'apply'], true],
  ] as const)('omits approval events without a review for %j', async (args, hasReview) => {
    const { exitCode, frames } = await captureCommand(() =>
      runCli([...args, '--format', 'ndjson']),
    );
    expect(exitCode).toBe(1);
    expect(frames).toHaveLength(hasReview ? 3 : 2);
    expect(frames[0]).toMatchObject({ type: 'started', sequence: 1 });
    if (hasReview)
      expect(frames[1]).toMatchObject({
        type: 'approval_required',
        sequence: 2,
        review: { command: 'edit prepare' },
      });
    expect(frames.at(-1)).toMatchObject({
      type: 'failed',
      sequence: hasReview ? 3 : 2,
      ok: false,
      exitCode: 1,
      error: { code: 'APPROVAL_REQUIRED', retryable: false },
    });
  });

  it.each([
    ['json', 'EDIT_TRACK_FAMILY_MISMATCH', 'timeline.setTrackMuted'],
    ['ndjson', 'EDIT_TRACK_FAMILY_MISMATCH', 'timeline.setTrackMuted'],
    ['json', 'EDIT_OPERATION_REJECTED', 'timeline.setTrackLabelColor'],
    ['ndjson', 'EDIT_OPERATION_REJECTED', 'timeline.setTrackLabelColor'],
  ] as const)('keeps the %s failure typed for %s', async (format, code, operation) => {
    const parsed = {
      values: { format },
      positionals: ['edit', 'prepare', operation],
      help: false,
      version: false,
      error: undefined,
    } satisfies ParsedCommandLine;
    const { exitCode, text, frames } = await captureCommand(() =>
      runMachineCommand(parsed, ['edit'], async () => {
        emitStructuredCliValue({ type: 'error', code, message: 'CANARY_PRIVATE_DETAIL' });
        return 2;
      }),
    );
    expect(text).not.toContain('CANARY_PRIVATE_DETAIL');
    expect(exitCode).toBe(2);
    expect(frames).toHaveLength(format === 'ndjson' ? 2 : 1);
    expect(frames.at(-1)).toMatchObject({
      command: 'edit prepare',
      ok: false,
      exitCode: 2,
      error: { code, retryable: false },
      ...(format === 'ndjson' ? { type: 'failed', sequence: 2 } : {}),
    });
  });

  it('explains why a track color edit cannot overwrite saved history', async () => {
    const response = await machineFailure('EDIT_HISTORY_CONFLICT');
    expect(response.error).toMatchObject({
      code: 'EDIT_HISTORY_CONFLICT',
      retryable: false,
      message: 'This edit cannot proceed while saved Undo or Redo history exists.',
      remediation: 'Preserve the saved history and use an operation that supports it.',
    });
  });

  it.each([
    ['json', 'emitted'],
    ['json', 'thrown'],
    ['ndjson', 'emitted'],
    ['ndjson', 'thrown'],
  ] as const)('preserves an uncertain lifecycle outcome in %s (%s)', async (format, mode) => {
    const parsed = {
      values: { format, apply: true, 'expected-generation': '0' },
      positionals: ['project', 'trash', 'synthetic'],
      help: false,
      version: false,
      error: undefined,
    } satisfies ParsedCommandLine;
    const { exitCode, text, frames } = await captureCommand(() =>
      runMachineCommand(parsed, ['project'], async () => {
        if (mode === 'thrown')
          throw new CommandFailure('PROJECT_LIFECYCLE_OUTCOME_UNKNOWN', 'CANARY_PRIVATE_DETAIL');
        emitStructuredCliValue({
          type: 'error',
          code: 'PROJECT_LIFECYCLE_OUTCOME_UNKNOWN',
          message: 'CANARY_PRIVATE_DETAIL',
        });
        return 1;
      }),
    );
    expect(text).not.toContain('CANARY_PRIVATE_DETAIL');
    expect(exitCode).toBe(1);
    expect(frames).toHaveLength(format === 'ndjson' ? 2 : 1);
    expect(frames.at(-1)).toMatchObject({
      command: 'project trash',
      ok: false,
      exitCode: 1,
      error: {
        code: 'PROJECT_LIFECYCLE_OUTCOME_UNKNOWN',
        retryable: false,
        remediation:
          'Inspect the project. Retry only the exact original request with its expected revision, expected generation, and idempotency key.',
      },
      ...(format === 'ndjson' ? { type: 'failed', sequence: 2 } : {}),
    });
  });

  it.each([
    ['json', 'emitted'],
    ['json', 'thrown'],
    ['ndjson', 'emitted'],
    ['ndjson', 'thrown'],
  ] as const)(
    'handles inconsistent project show failure and typed throws in %s (%s)',
    async (format, mode) => {
      const output: string[] = [];
      const write = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
        output.push(String(chunk));
        return true;
      });
      try {
        const parsed = {
          values: { format, 'request-id': 'typed-failure' },
          positionals: ['project', 'show'],
          help: false,
          version: false,
          error: undefined,
        } satisfies ParsedCommandLine;
        const exitCode = await runMachineCommand(parsed, ['project'], async () => {
          if (mode === 'thrown')
            throw new CommandFailure('PROJECT_FOLDER_MISSING', 'CANARY_SECRET');
          emitStructuredCliValue({
            type: 'error',
            code: 'PROJECT_FOLDER_MISSING',
            message: 'CANARY_SECRET',
          });
          return 0;
        });
        const text = output.join('');
        const frames = text
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line));
        expect(text).not.toContain('CANARY_SECRET');
        expect(exitCode).toBe(1);
        expect(frames).toHaveLength(format === 'ndjson' ? 2 : 1);
        expect(frames.at(-1)).toMatchObject({
          ok: false,
          exitCode: 1,
          error: { code: 'PROJECT_FOLDER_MISSING' },
          ...(format === 'ndjson' ? { type: 'failed', sequence: 2 } : {}),
        });
      } finally {
        write.mockRestore();
      }
    },
  );

  it.each(['json', 'ndjson'] as const)(
    'preserves error-shaped asset data in %s',
    async (format) => {
      const output: string[] = [];
      const write = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
        output.push(String(chunk));
        return true;
      });
      try {
        const parsed = {
          values: { format },
          positionals: ['assets', 'show'],
          help: false,
          version: false,
          error: undefined,
        } satisfies ParsedCommandLine;
        const data = {
          type: 'error',
          kind: 'error',
          code: 'PROJECT_FOLDER_MISSING',
          error: 'domain data',
          fileExists: true,
        };
        const exitCode = await runMachineCommand(parsed, ['assets'], async () => {
          emitStructuredCliValue(data);
          return 0;
        });
        const frames = output
          .join('')
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line));
        expect(exitCode).toBe(0);
        expect(frames.at(-1)).toMatchObject({
          ok: true,
          exitCode: 0,
          result: data,
          ...(format === 'ndjson' ? { type: 'completed', sequence: 2 } : {}),
        });
      } finally {
        write.mockRestore();
      }
    },
  );

  it.each(['json', 'ndjson'] as const)(
    'maps an unsupported dispatch exit code to a schema-valid failure in %s',
    async (format) => {
      const output: string[] = [];
      const write = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
        output.push(String(chunk));
        return true;
      });
      try {
        const parsed = {
          values: { format, 'request-id': 'exit-mapping' },
          positionals: ['project', 'show'],
          help: false,
          version: false,
          error: undefined,
        } satisfies ParsedCommandLine;
        const exitCode = await runMachineCommand(parsed, ['project'], async () => {
          emitStructuredCliValue({
            kind: 'error',
            code: 'PROJECT_FOLDER_MISSING',
            message: 'CANARY_SECRET',
          });
          return 7;
        });
        const text = output.join('');
        const frames = text
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line));
        expect(text).not.toContain('CANARY');
        expect(exitCode).toBe(1);
        expect(frames).toHaveLength(format === 'ndjson' ? 2 : 1);
        if (format === 'ndjson') expect(frames[0]).toMatchObject({ type: 'started', sequence: 1 });
        expect(frames.at(-1)).toMatchObject({
          schemaVersion: 1,
          requestId: 'exit-mapping',
          command: 'project show',
          ok: false,
          exitCode: 1,
          warnings: [],
          error: { code: 'PROJECT_FOLDER_MISSING', retryable: false },
          ...(format === 'ndjson' ? { type: 'failed', sequence: 2 } : {}),
        });
      } finally {
        write.mockRestore();
      }
    },
  );

  it.each(folderCodes)(
    'preserves known code %s using the redacted generic details',
    async (code) => {
      const response = await machineFailure(code);
      expect(response).toMatchObject({
        schemaVersion: 1,
        requestId: 'test-request',
        command: 'project show',
        ok: false,
        exitCode: 1,
        warnings: [],
        error: {
          code,
          message: 'The saved project, plan, or media failed validation.',
          retryable: false,
          remediation: 'Check the supplied project, reviewed plan and available files.',
        },
      });
    },
  );

  it('reports an uncertain rename outcome with fixed reconciliation guidance', async () => {
    const response = await machineFailure('PROJECT_RENAME_OUTCOME_UNKNOWN');
    expect(response.error).toEqual({
      code: 'PROJECT_RENAME_OUTCOME_UNKNOWN',
      message: 'The rename may have completed, but the project folder did not close cleanly.',
      retryable: false,
      remediation:
        'Inspect the saved project. Retry only the exact original rename request, including its expected revision and idempotency key.',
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

  it.each([true, false])(
    'preserves the confirmed result or primary error and reports a fixed cleanup warning (success=%s)',
    async (success) => {
      const output: string[] = [];
      const write = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
        output.push(String(chunk));
        return true;
      });
      try {
        const parsed = {
          values: {
            format: 'json',
            'request-id': 'duplicate-cleanup',
            apply: true,
            'expected-revision': 'revision-1',
            'idempotency-key': 'duplicate-key',
          },
          positionals: ['project', 'duplicate', 'source', 'Copy'],
          help: false,
          version: false,
          error: undefined,
        } satisfies ParsedCommandLine;
        const exitCode = await runMachineCommand(parsed, ['project'], async () => {
          emitStructuredCliValue(
            success
              ? {
                  kind: 'project-duplicated',
                  projectId: 'copy',
                  resultingRevision: 'revision-2',
                  cleanupWarning: true,
                }
              : { type: 'error', code: 'PROJECT_FOLDER_MISSING', cleanupWarning: true },
          );
          return success ? 0 : 1;
        });
        const result = JSON.parse(output.join(''));
        expect(exitCode).toBe(success ? 0 : 1);
        expect(result.warnings).toEqual([
          'Project duplication cleanup was not confirmed. Temporary media or open folder resources may remain.',
        ]);
        if (success) expect(result.result).toMatchObject({ resultingRevision: 'revision-2' });
        else expect(result.error.code).toBe('PROJECT_FOLDER_MISSING');
      } finally {
        write.mockRestore();
      }
    },
  );

  it.each([
    ['create', 'New'],
    ['package', 'unpack', 'fixture.json'],
  ])('reports fixed creation cleanup warnings in the machine envelope', async (...positionals) => {
    const output: string[] = [];
    const write = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      output.push(String(chunk));
      return true;
    });
    try {
      const parsed = {
        values: { format: 'json', 'request-id': 'creation-cleanup' },
        positionals: ['project', ...positionals],
        help: false,
        version: false,
        error: undefined,
      } satisfies ParsedCommandLine;
      const exitCode = await runMachineCommand(parsed, ['project'], async () => {
        emitStructuredCliValue({
          type: 'error',
          code: 'PROJECT_FOLDER_CHANGED',
          cleanupWarning: true,
        });
        return 1;
      });
      expect(exitCode).toBe(1);
      expect(JSON.parse(output.join(''))).toMatchObject({
        ok: false,
        error: { code: 'PROJECT_FOLDER_CHANGED' },
        warnings: [
          'Project folder creation cleanup was not confirmed. Temporary media or open folder resources may remain.',
        ],
      });
    } finally {
      write.mockRestore();
    }
  });

  it('does not accept an unknown folder-prefixed code', async () => {
    const response = await machineFailure('PROJECT_FOLDER_UNRECOGNIZED');
    expect(response.error).toEqual({
      code: 'COMMAND_FAILED',
      message: 'The command could not finish.',
      retryable: false,
      remediation: 'Inspect the local project and retry after resolving the problem.',
    });
  });
});

describe('OPS-02-T2 typed machine errors and exit mapping', () => {
  it('lists unique schema-valid typed codes, including ones that used to collapse', () => {
    const codes = listMachineErrorCodes();
    expect(new Set(codes).size).toBe(codes.length);
    for (const code of codes) expect(code).toMatch(/^[A-Z][A-Z_0-9]*$/u);
    expect(codes).toEqual(
      expect.arrayContaining([
        'USAGE',
        'UNKNOWN_COMMAND',
        'UNSUPPORTED',
        'CANCELLED',
        'COMMAND_FAILED',
        'PROJECT_FOLDER_BUSY',
        'CAPABILITY_NOT_FOUND',
        ...folderCodes,
        'IO_ERROR',
        'DATABASE_ERROR',
        'JOB_STATE_UNAVAILABLE',
        'PROJECT_FILE_INVALID',
        'PROJECT_HEAD_SAVE_FAILED',
        'COVER_INPUT_INVALID',
        'COVER_INPUT_UNSUPPORTED',
      ]),
    );
  });

  it('keeps invalid cover media out of edit-plan input errors', async () => {
    const invalid = await machineFailure('COVER_INPUT_INVALID');
    expect(invalid.error).toEqual({
      code: 'COVER_INPUT_INVALID',
      message: 'The MP4 source could not be inspected as a stable local file.',
      retryable: false,
      remediation: 'Choose an existing H.264/AAC MP4 source and inspect it before retrying.',
    });

    const unsupported = await machineFailure('UNSUPPORTED_MP4');
    expect(unsupported.error).toEqual({
      code: 'COVER_INPUT_UNSUPPORTED',
      message:
        'The MP4 does not contain one supported H.264 video stream and one AAC audio stream.',
      retryable: false,
      remediation:
        'Choose a supported H.264/AAC MP4 source and inspect its streams before retrying.',
    });
  });

  it.each([
    ['USAGE', 1, 2],
    ['UNKNOWN_COMMAND', 1, 2],
    ['USAGE', 130, 2],
    ['COMMAND_FAILED', 1, 1],
    ['COMMAND_FAILED', 2, 2],
    ['COMMAND_FAILED', 7, 1],
    ['CANCELLED', 130, 130],
    ['CANCELLED', 143, 143],
    ['PROJECT_FOLDER_BUSY', 1, 1],
  ] as const)('maps %s with dispatcher exit %i to %i', (code, dispatcherExit, expected) => {
    const exitCode = machineExitCode(code, dispatcherExit);
    expect(exitCode).toBe(expected);
    const frame = {
      schemaVersion: 1,
      requestId: 'exit-map',
      command: 'project show',
      ok: false,
      exitCode,
      warnings: [],
      error: { code, message: 'm', retryable: false, remediation: 'r' },
      sequence: 2,
      type: exitCode === 130 || exitCode === 143 ? 'cancelled' : 'failed',
    };
    expect(validateMachineFrame(frame), JSON.stringify(validateMachineFrame.errors)).toBe(true);
  });

  it.each([
    'IO_ERROR',
    'DATABASE_ERROR',
    'JOB_STATE_UNAVAILABLE',
    'PROJECT_FILE_INVALID',
    'PROJECT_HEAD_SAVE_FAILED',
  ])('keeps %s typed with a fixed message', async (code) => {
    const response = await machineFailure(code);
    expect(response).toMatchObject({ ok: false, exitCode: 1, error: { code, retryable: false } });
    expect(validateMachineFrame(response), JSON.stringify(validateMachineFrame.errors)).toBe(true);
  });

  it.each([
    ['unknown verb', ['frobnicate'], 'UNKNOWN_COMMAND', 2],
    ['unsupported action', ['operations', 'extra'], 'UNSUPPORTED', 2],
    ['unlisted capability', ['capabilities', 'show', 'no.such-op'], 'CAPABILITY_NOT_FOUND', 1],
  ] as const)(
    'reports %s with stable codes on stdout only',
    async (_label, args, code, exitCode) => {
      for (const format of ['json', 'ndjson'] as const) {
        const run = await captureCommand(() => runCli([...args, '--format', format]));
        expect(run.exitCode).toBe(exitCode);
        expect(run.diagnostics).not.toContain('{');
        expect(run.frames).toHaveLength(format === 'ndjson' ? 2 : 1);
        for (const frame of run.frames)
          expect(validateMachineFrame(frame), JSON.stringify(validateMachineFrame.errors)).toBe(
            true,
          );
        expect(run.frames.at(-1)).toMatchObject({
          ok: false,
          exitCode,
          error: { code },
          ...(format === 'ndjson' ? { type: 'failed' } : {}),
        });
      }
    },
  );

  it('rejects an unknown output format as USAGE with exit 2', async () => {
    const run = await captureCommand(() => runCli(['operations', '--format', 'yaml']));
    expect(run.exitCode).toBe(2);
    expect(run.frames.at(-1)).toMatchObject({ ok: false, exitCode: 2, error: { code: 'USAGE' } });
    expect(validateMachineFrame(run.frames.at(-1))).toBe(true);
  });

  it('returns the operation registry in a successful envelope with exit 0', async () => {
    const run = await captureCommand(() => runCli(['operations', '--format', 'json']));
    expect(run.exitCode).toBe(0);
    expect(run.diagnostics).toBe('');
    expect(run.frames).toHaveLength(1);
    expect(run.frames[0]).toMatchObject({
      ok: true,
      exitCode: 0,
      command: 'operations',
      result: { schemaVersion: 1, id: 'joy-media.editor-operation-descriptor' },
    });
    expect(validateMachineFrame(run.frames[0])).toBe(true);
  });
});
