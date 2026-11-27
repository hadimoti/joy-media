import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseStudioEditArguments } from '../cli.js';
import { withStructuredCliOutput } from '../utils/logger.js';
import { handleWorkerCommand } from './worker-cmd.js';
import { handleSpeechCommand } from './speech-command.js';
import { handleStudioCommand } from './studio.js';

let root = '';
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'joy-speech-command-'));
  for (const key of Object.keys(process.env)) {
    if (key.startsWith('JOY_MEDIA_SPEECH_')) vi.stubEnv(key, '');
  }
  vi.stubEnv('JOY_MEDIA_HOME', root);
  writeFileSync(join(root, 'text.txt'), 'Local speech fixture.');
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

describe.each(['worker', 'studio'] as const)('%s local speech dispatch', (entry) => {
  async function invoke(action: string, extra: Record<string, unknown>) {
    const records: unknown[] = [];
    const flags = {
      ...parseStudioEditArguments([], []).flags,
      json: true,
      sqlitePath: join(root, 'projects.sqlite3'),
      ...extra,
    };
    const exitCode = await withStructuredCliOutput(
      { diagnostics: false, emit: (record) => records.push(record) },
      () =>
        entry === 'worker'
          ? handleWorkerCommand(['speech', action], flags)
          : handleStudioCommand(['speech', action], flags, parseStudioEditArguments),
    );
    return { exitCode, records };
  }

  it('denies synthesis without explicit consent before local setup or file work', async () => {
    const result = await invoke('synthesize', {
      language: 'en-US',
      speechModel: 'kokoro-82m',
      textFile: join(root, 'text.txt'),
      output: join(root, 'voice.wav'),
    });
    expect(result.exitCode).toBe(1);
    expect(result.records).toEqual([
      {
        schemaVersion: 1,
        kind: 'speech-job-error',
        error: {
          code: 'CONSENT_DENIED',
          message: expect.any(String),
        },
      },
    ]);
    expect(readdirSync(root)).toEqual(['text.txt']);
  });

  it('reports missing transcription setup without provisioning a project or output', async () => {
    const result = await invoke('transcribe', {
      language: 'en-US',
      project: 'speech-fixture',
      asset: 'audio-fixture',
      output: join(root, 'transcript.json'),
    });
    expect(result.exitCode).toBe(1);
    expect(result.records).toEqual([
      {
        schemaVersion: 1,
        kind: 'speech-job-error',
        error: {
          code: 'SETUP_REQUIRED',
          message: expect.any(String),
        },
      },
    ]);
    expect(existsSync(join(root, 'projects.sqlite3'))).toBe(false);
    expect(readdirSync(root)).toEqual(['text.txt']);
  });
});

describe('unsupported speech platforms', () => {
  it('rejects dispatch before model or source access while keeping status available', async () => {
    const original = Object.getOwnPropertyDescriptor(process, 'platform')!;
    Object.defineProperty(process, 'platform', { ...original, value: 'darwin' });
    try {
      const records: unknown[] = [];
      const available = vi.fn(() => ({ synthesis: {} }));
      const flags = {
        ...parseStudioEditArguments([], []).flags,
        json: true,
        language: 'en-US',
        project: 'synthetic',
        asset: 'asset',
        output: join(root, 'out.json'),
      };
      const code = await withStructuredCliOutput(
        { diagnostics: false, emit: (record) => records.push(record) },
        () => handleSpeechCommand(['transcribe'], flags, { availability: available }),
      );
      expect(code).toBe(1);
      expect(available).not.toHaveBeenCalled();
      expect(records).toMatchObject([{ error: { code: 'SETUP_REQUIRED' } }]);
      const statusFlags = { ...parseStudioEditArguments([], []).flags, json: true };
      const status = await withStructuredCliOutput(
        { diagnostics: false, emit: () => undefined },
        () => handleSpeechCommand(['status'], statusFlags),
      );
      expect(status).toBe(0);
      expect(readdirSync(root)).toEqual(['text.txt']);
    } finally {
      Object.defineProperty(process, 'platform', original);
    }
  });
});
