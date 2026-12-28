import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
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

  it('forwards safe local Chatterbox preset --name slugs without --asset and fails closed on missing or invalid presets', async () => {
    const chatterboxScript = [
      "const fs=require('node:fs');const a=process.argv;",
      "const r=JSON.parse(fs.readFileSync(a[a.indexOf('--request')+1],'utf8'));",
      "const o=a[a.indexOf('--output-dir')+1];",
      "if(r.type!=='speech.synthesize'||r.sourcePath||r.referencePath||!r.voiceId)process.exit(7);",
      `fs.writeFileSync(${JSON.stringify(join(root, 'runner-request.json'))},JSON.stringify(r));`,
      `fs.writeFileSync(o+'/voice.wav',Buffer.from(${JSON.stringify(wav().toString('base64'))},'base64'));`,
      "fs.writeFileSync(o+'/timings.json',JSON.stringify({durationUs:100000,timingSource:'unavailable',words:[]}));",
    ].join('');
    const chatterboxAvailability: SpeechAvailability = {
      synthesis: {
        'chatterbox-fa': {
          runner: {
            command: process.execPath,
            prefixArgs: ['-e', chatterboxScript, '--'],
            ...(testPython ? { supervisorPython: testPython } : {}),
          },
          modelPath: join(root, 'chatterbox-fa'),
          scriptPath: 'synthesize_chatterbox.py',
        },
        'chatterbox-en': {
          runner: {
            command: process.execPath,
            prefixArgs: ['-e', chatterboxScript, '--'],
            ...(testPython ? { supervisorPython: testPython } : {}),
          },
          modelPath: join(root, 'chatterbox-en'),
          scriptPath: 'synthesize_chatterbox.py',
        },
      },
    };

    // Valid Persian preset without --asset succeeds and forwards voiceId
    writeFileSync(join(root, 'fa.txt'), 'سلام دنیا');
    const faPreset = await invoke(
      {
        language: 'fa-IR',
        speechModel: 'chatterbox-fa',
        name: 'hadi-persian',
        textFile: join(root, 'fa.txt'),
        output: join(root, 'fa-preset.wav'),
      },
      chatterboxAvailability,
    );
    expect(faPreset.exitCode).toBe(0);
    expect(faPreset.records).toEqual([
      expect.objectContaining({
        operation: 'synthesize',
        route: 'local-process',
        language: 'fa-IR',
        modelId: 'chatterbox-fa',
        voiceId: 'hadi-persian',
        output: join(root, 'fa-preset.wav'),
      }),
    ]);
    expect(JSON.parse(readFileSync(join(root, 'runner-request.json'), 'utf8'))).toMatchObject({
      modelId: 'chatterbox-fa',
      language: 'fa-IR',
      voiceId: 'hadi-persian',
    });

    // Valid English preset without --asset succeeds and forwards voiceId
    const enPreset = await invoke(
      {
        language: 'en-US',
        speechModel: 'chatterbox-en',
        name: 'hadi-english',
        output: join(root, 'en-preset.wav'),
      },
      chatterboxAvailability,
    );
    expect(enPreset.exitCode).toBe(0);
    expect(JSON.parse(readFileSync(join(root, 'runner-request.json'), 'utf8'))).toMatchObject({
      modelId: 'chatterbox-en',
      language: 'en-US',
      voiceId: 'hadi-english',
    });

    // Neither --asset nor --name still throws SOURCE_UNAVAILABLE for chatterbox-fa
    const probe = vi.fn(() => chatterboxAvailability);
    const noSource = await invoke(
      {
        language: 'fa-IR',
        speechModel: 'chatterbox-fa',
        textFile: join(root, 'fa.txt'),
        output: join(root, 'missing-source.wav'),
      },
      chatterboxAvailability,
      probe,
    );
    expect(noSource.exitCode).toBe(1);
    expect(noSource.records).toEqual([
      expect.objectContaining({ error: expect.objectContaining({ code: 'SOURCE_UNAVAILABLE' }) }),
    ]);
    expect(probe).not.toHaveBeenCalled();

    // Invalid/traversal preset slugs fail closed before probing
    for (const badName of [
      '../escape',
      '..',
      'Hadi-Persian',
      'hadi_persian',
      '-bad',
      'a'.repeat(65),
    ]) {
      const bad = await invoke(
        {
          language: 'fa-IR',
          speechModel: 'chatterbox-fa',
          name: badName,
          textFile: join(root, 'fa.txt'),
          output: join(root, 'bad-preset.wav'),
        },
        chatterboxAvailability,
        probe,
      );
      expect(bad.exitCode).toBe(2);
      expect(bad.records).toEqual([
        expect.objectContaining({ error: expect.objectContaining({ code: 'USAGE' }) }),
      ]);
    }

    // Combining --asset with --name fails closed
    const combo = await invoke(
      {
        language: 'fa-IR',
        speechModel: 'chatterbox-fa',
        project: 'proj-1',
        asset: 'asset-1',
        name: 'hadi-persian',
        textFile: join(root, 'fa.txt'),
        output: join(root, 'combo.wav'),
      },
      chatterboxAvailability,
      probe,
    );
    expect(combo.exitCode).toBe(2);
    expect(combo.records).toEqual([
      expect.objectContaining({ error: expect.objectContaining({ code: 'USAGE' }) }),
    ]);

    // Kokoro rejects preset --name
    const kokoroPreset = await invoke(
      {
        language: 'en-US',
        speechModel: 'kokoro-82m',
        name: 'hadi-english',
        output: join(root, 'kokoro-preset.wav'),
      },
      available(),
      probe,
    );
    expect(kokoroPreset.exitCode).toBe(2);
    expect(kokoroPreset.records).toEqual([
      expect.objectContaining({ error: expect.objectContaining({ code: 'USAGE' }) }),
    ]);
    expect(probe).not.toHaveBeenCalled();
    expectPrivateCleanup();
  });

  it('lists installed MIT voice presets with optional --language filter and rejects unsupported flags', async () => {
    const presetsDir = join(root, 'presets');
    mkdirSync(join(presetsDir, 'chatterbox-fa', 'hadi-persian'), { recursive: true });
    mkdirSync(join(presetsDir, 'chatterbox-en', 'hadi-english'), { recursive: true });
    writeFileSync(
      join(presetsDir, 'chatterbox-fa', 'hadi-persian', 'reference_24k.wav'),
      'fa-ref-wav',
    );
    writeFileSync(
      join(presetsDir, 'chatterbox-en', 'hadi-english', 'reference_24k.wav'),
      'en-ref-wav',
    );
    writeFileSync(
      join(presetsDir, 'preset_manifest.json'),
      JSON.stringify({
        version: '1.0',
        voices: [
          {
            id: 'hadi-persian',
            label: 'Hadi Persian (Signature)',
            modelId: 'chatterbox-fa',
            language: 'fa-IR',
            license: 'MIT',
            commercialAllowed: true,
            requiresReferenceAudio: false,
            defaultExaggeration: 0.52,
          },
          {
            id: 'hadi-english',
            label: 'Hadi English (Signature)',
            modelId: 'chatterbox-en',
            language: 'en-US',
            license: 'MIT',
            commercialAllowed: true,
            requiresReferenceAudio: false,
            defaultExaggeration: 0.5,
          },
        ],
      }),
    );
    vi.stubEnv('JOY_MEDIA_SPEECH_PRESETS_DIR', presetsDir);

    const runPresets = async (
      args: readonly string[],
      extraFlags: Record<string, unknown> = {},
    ) => {
      const records: unknown[] = [];
      const flags = {
        ...parseStudioEditArguments([], []).flags,
        json: true,
        ...extraFlags,
      };
      const exitCode = await withStructuredCliOutput(
        { diagnostics: false, emit: (record) => records.push(record) },
        () => handleSpeechCommand(args, flags),
      );
      return { exitCode, records };
    };

    const all = await runPresets(['presets']);
    expect(all.exitCode).toBe(0);
    expect(all.records).toEqual([
      {
        schemaVersion: 1,
        kind: 'speech-presets-list',
        total: 2,
        ready: 2,
        voices: [
          expect.objectContaining({
            id: 'hadi-persian',
            modelId: 'chatterbox-fa',
            language: 'fa-IR',
            license: 'MIT',
            ready: true,
          }),
          expect.objectContaining({
            id: 'hadi-english',
            modelId: 'chatterbox-en',
            language: 'en-US',
            license: 'MIT',
            ready: true,
          }),
        ],
      },
    ]);
    expect(JSON.stringify(all.records)).not.toContain(presetsDir);

    const faOnly = await runPresets(['presets'], { language: 'fa-IR' });
    expect(faOnly.exitCode).toBe(0);
    expect(faOnly.records).toEqual([
      expect.objectContaining({
        schemaVersion: 1,
        kind: 'speech-presets-list',
        total: 1,
        ready: 1,
        voices: [expect.objectContaining({ id: 'hadi-persian', language: 'fa-IR' })],
      }),
    ]);

    const enOnly = await runPresets(['presets'], { language: 'en-US' });
    expect(enOnly.exitCode).toBe(0);
    expect(enOnly.records).toEqual([
      expect.objectContaining({
        schemaVersion: 1,
        kind: 'speech-presets-list',
        total: 1,
        ready: 1,
        voices: [expect.objectContaining({ id: 'hadi-english', language: 'en-US' })],
      }),
    ]);

    const status = await runPresets(['status']);
    expect(status.exitCode).toBe(0);
    expect(status.records).toEqual([
      expect.objectContaining({
        schemaVersion: 1,
        kind: 'speech-capability-status',
        presets: expect.objectContaining({ total: 2, ready: 2 }),
      }),
    ]);
    expect(JSON.stringify(status.records)).not.toContain(presetsDir);

    // Reject invalid language, extra positional args, and mutation flags with exit code 2
    for (const [args, extraFlags] of [
      [['presets'], { language: 'fr-FR' }],
      [['presets', 'extra'], {}],
      [['presets'], { output: join(root, 'out.wav') }],
      [['presets'], { project: 'proj-1' }],
      [['presets'], { consent: true }],
      [['presets'], { name: 'hadi-persian' }],
    ] as const) {
      const bad = await runPresets(args, extraFlags);
      expect(bad.exitCode).toBe(2);
      expect(bad.records).toEqual([
        expect.objectContaining({
          schemaVersion: 1,
          kind: 'speech-presets-list-error',
          error: expect.objectContaining({ code: 'USAGE' }),
        }),
      ]);
    }
  });
});
