import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SPEECH_TEXT_MAX_BYTES, type SpeechAvailability } from '@joy-media/worker/speech-dispatch';
import { parseStudioEditArguments } from '../cli.js';
import { withStructuredCliOutput } from '../utils/logger.js';
import { handleSpeechCommand, signalSpeechCommand } from './speech-command.js';

function resolveTestPython(): string | undefined {
  if (process.env.JOY_MEDIA_TEST_PYTHON) return process.env.JOY_MEDIA_TEST_PYTHON;
  const launchers = process.platform === 'win32' ? [['py', '-3'], ['python']] : [['python3']];
  for (const [command, ...prefix] of launchers) {
    try {
      const candidate = execFileSync(
        command!,
        [...prefix, '-I', '-S', '-c', 'import sys;print(sys.executable)'],
        {
          encoding: 'utf8',
          windowsHide: true,
          timeout: 3000,
          stdio: ['ignore', 'pipe', 'ignore'],
        },
      ).trim();
      if (candidate && existsSync(candidate)) return candidate;
    } catch {
      /* Try the next local interpreter. */
    }
  }
  return undefined;
}
const testPython = resolveTestPython();

let root = '';
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'joy-speech-dispatch-'));
  vi.stubEnv('JOY_MEDIA_HOME', root);
  writeFileSync(join(root, 'text.txt'), 'Hello fixture.');
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

function wav(): Buffer {
  const result = Buffer.alloc(44 + 4_800 * 4);
  result.write('RIFF', 0);
  result.writeUInt32LE(result.length - 8, 4);
  result.write('WAVEfmt ', 8);
  result.writeUInt32LE(16, 16);
  result.writeUInt16LE(1, 20);
  result.writeUInt16LE(2, 22);
  result.writeUInt32LE(48_000, 24);
  result.writeUInt32LE(192_000, 28);
  result.writeUInt16LE(4, 32);
  result.writeUInt16LE(16, 34);
  result.write('data', 36);
  result.writeUInt32LE(result.length - 44, 40);
  return result;
}

function available(script?: string): SpeechAvailability {
  const defaultScript = [
    "const fs=require('node:fs');const a=process.argv;",
    "const r=JSON.parse(fs.readFileSync(a[a.indexOf('--request')+1],'utf8'));",
    "const o=a[a.indexOf('--output-dir')+1];",
    "if(r.type!=='speech.synthesize'||r.modelId!=='kokoro-82m'||r.sourcePath||r.referencePath)process.exit(7);",
    `fs.writeFileSync(${JSON.stringify(join(root, 'runner-request.json'))},JSON.stringify(r));`,
    `fs.writeFileSync(o+'/voice.wav',Buffer.from(${JSON.stringify(wav().toString('base64'))},'base64'));`,
    "fs.writeFileSync(o+'/timings.json',JSON.stringify({durationUs:100000,timingSource:'native',words:[{text:'Hello',startUs:0,endUs:50000}]}));",
  ].join('');
  return {
    synthesis: {
      'kokoro-82m': {
        runner: {
          command: process.execPath,
          prefixArgs: ['-e', script ?? defaultScript, '--'],
          ...(testPython ? { supervisorPython: testPython } : {}),
        },
        modelPath: join(root, 'fixture-model'),
        scriptPath: 'owned-fixture.py',
      },
    },
  };
}

async function invoke(
  overrides: Record<string, unknown> = {},
  config: SpeechAvailability = available(),
  observeAvailability = vi.fn(() => config),
) {
  const records: unknown[] = [];
  const flags = {
    ...parseStudioEditArguments([], []).flags,
    json: true,
    language: 'en-US',
    speechModel: 'kokoro-82m',
    textFile: join(root, 'text.txt'),
    consent: true,
    output: join(root, 'voice.wav'),
    ...overrides,
  };
  const exitCode = await withStructuredCliOutput(
    { diagnostics: false, emit: (record) => records.push(record) },
    () => handleSpeechCommand(['synthesize'], flags, { availability: observeAvailability }),
  );
  return { exitCode, records, observeAvailability };
}

function expectPrivateCleanup() {
  expect(readdirSync(root).filter((entry) => entry.startsWith('.joy-speech-'))).toEqual([]);
}

describe('local speech dispatch with owned runner processes', () => {
  it('publishes a verified WAV and timing receipt without reading a reference or creating a project', async () => {
    const result = await invoke();
    expect(result.exitCode).toBe(0);
    expect(result.records).toEqual([
      expect.objectContaining({
        schemaVersion: 1,
        kind: 'speech-job-result',
        operation: 'synthesize',
        route: 'local-process',
        language: 'en-US',
        modelId: 'kokoro-82m',
        output: join(root, 'voice.wav'),
        sha256: createHash('sha256').update(wav()).digest('hex'),
        bytes: wav().length,
        descriptor: { mimeType: 'audio/wav', durationUs: 100000 },
        speech: {
          durationUs: 100000,
          timingSource: 'native',
          words: [{ text: 'Hello', startUs: 0, endUs: 50000 }],
        },
      }),
    ]);
    expect(readFileSync(join(root, 'voice.wav'))).toEqual(wav());
    expect(JSON.parse(readFileSync(join(root, 'runner-request.json'), 'utf8'))).toMatchObject({
      text: 'Hello fixture.',
      modelId: 'kokoro-82m',
    });
    expect(existsSync(join(root, 'projects.sqlite3'))).toBe(false);
    expectPrivateCleanup();
  });

  it('checks explicit consent before probing availability or reading the text file', async () => {
    const probe = vi.fn(() => available());
    const result = await invoke(
      { consent: false, textFile: join(root, 'missing.txt') },
      available(),
      probe,
    );
    expect(result.exitCode).toBe(1);
    expect(result.records).toEqual([
      expect.objectContaining({
        error: expect.objectContaining({ code: 'CONSENT_DENIED' }),
      }),
    ]);
    expect(probe).not.toHaveBeenCalled();
    expect(existsSync(join(root, 'runner-request.json'))).toBe(false);
    expectPrivateCleanup();
  });

  it('keeps existing output bytes and never starts inference', async () => {
    const original = Buffer.from('existing file');
    writeFileSync(join(root, 'voice.wav'), original);
    const result = await invoke();
    expect(result.exitCode).toBe(1);
    expect(result.records).toEqual([
      expect.objectContaining({
        error: expect.objectContaining({ code: 'OUTPUT_EXISTS' }),
      }),
    ]);
    expect(readFileSync(join(root, 'voice.wav'))).toEqual(original);
    expect(existsSync(join(root, 'runner-request.json'))).toBe(false);
    expectPrivateCleanup();
  });

  it('rejects blank or over-budget text before probing or creating private files', async () => {
    for (const [text, exitCode, code] of [
      ['   ', 2, 'USAGE'],
      ['x'.repeat(1001), 2, 'USAGE'],
      ['x'.repeat(SPEECH_TEXT_MAX_BYTES + 1), 1, 'SOURCE_UNAVAILABLE'],
    ] as const) {
      writeFileSync(join(root, 'text.txt'), text);
      const probe = vi.fn(() => available());
      const result = await invoke({}, available(), probe);
      expect(result.exitCode).toBe(exitCode);
      expect(result.records).toEqual([
        expect.objectContaining({
          error: expect.objectContaining({ code }),
        }),
      ]);
      expect(probe).not.toHaveBeenCalled();
      expectPrivateCleanup();
    }
  });

  it('does not publish malformed runner output', async () => {
    const script =
      "const fs=require('node:fs');const a=process.argv;const o=a[a.indexOf('--output-dir')+1];fs.writeFileSync(o+'/voice.wav','invalid');";
    const result = await invoke({}, available(script));
    expect(result.exitCode).toBe(1);
    expect(result.records).toEqual([
      expect.objectContaining({
        error: expect.objectContaining({ code: 'SPEECH_FAILED' }),
      }),
    ]);
    expect(existsSync(join(root, 'voice.wav'))).toBe(false);
    expectPrivateCleanup();
  });

  it.each(['SIGINT', 'SIGTERM'] as const)(
    'cancels an actual runner on %s and returns its conventional exit code',
    async (signal) => {
      const marker = join(root, 'runner.pid');
      const script = `require('node:fs').writeFileSync(${JSON.stringify(marker)},String(process.pid));setInterval(()=>{},1000);`;
      const pending = invoke({}, available(script));
      let pid: number | undefined;
      try {
        const deadline = Date.now() + 5000;
        while (!existsSync(marker) && Date.now() < deadline)
          await new Promise((done) => setTimeout(done, 10));
        expect(existsSync(marker)).toBe(true);
        pid = Number(readFileSync(marker, 'utf8'));
        expect(signalSpeechCommand(signal)).toBe(true);
        const result = await pending;
        expect(result.exitCode).toBe(signal === 'SIGTERM' ? 143 : 130);
        expect(result.records).toEqual([
          expect.objectContaining({
            error: expect.objectContaining({ code: 'CANCELED' }),
          }),
        ]);
        expect(existsSync(join(root, 'voice.wav'))).toBe(false);
        expect(() => process.kill(pid!, 0)).toThrow();
        expect(signalSpeechCommand(signal)).toBe(false);
        expectPrivateCleanup();
      } finally {
        signalSpeechCommand(signal);
        await pending;
        if (pid !== undefined) {
          try {
            process.kill(pid);
          } catch {
            /* the owned fixture already exited */
          }
        }
      }
    },
    10000,
  );

  it('honors an already-aborted parent without probing local setup', async () => {
    const controller = new AbortController();
    controller.abort();
    const probe = vi.fn(() => available());
    const result = await invoke({ machine: { signal: controller.signal } }, available(), probe);
    expect(result.exitCode).toBe(130);
    expect(probe).not.toHaveBeenCalled();
    expect(existsSync(join(root, 'voice.wav'))).toBe(false);
    expectPrivateCleanup();
  });
});
