import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createSandbox, type Sandbox } from './harness.js';

describe('local speech machine interface', () => {
  let sandbox: Sandbox;
  beforeEach(() => {
    sandbox = createSandbox('speech-machine');
  });
  afterEach(() => {
    sandbox.cleanup();
  });

  it.each(['worker', 'studio'] as const)(
    '%s rejects synthesis without consent using the versioned error contract',
    async (entry) => {
      const textPath = sandbox.path('input.txt');
      const outputPath = sandbox.path('voice.wav');
      writeFileSync(textPath, 'Synthetic speech input');
      const result = await sandbox.run([
        entry,
        'speech',
        'synthesize',
        '--language',
        'en-US',
        '--speech-model',
        'kokoro-82m',
        '--text-file',
        textPath,
        '--output',
        outputPath,
        '--format=json',
        '--request-id',
        'speech.no-consent',
      ]);
      expect(result.code).toBe(1);
      expect(result.stderr).toBe('');
      expect(result.json()).toMatchObject({
        schemaVersion: 1,
        requestId: 'speech.no-consent',
        ok: false,
        exitCode: 1,
        error: { code: 'CONSENT_DENIED' },
      });
      expect(existsSync(outputPath)).toBe(false);
    },
    60000,
  );

  it('emits a terminal failed event for transcription when local setup is unavailable', async () => {
    const outputPath = sandbox.path('transcript.json');
    const result = await sandbox.run(
      [
        'worker',
        'speech',
        'transcribe',
        '--language',
        'en-US',
        '--project',
        'synthetic-project',
        '--asset',
        'synthetic-audio',
        '--output',
        outputPath,
        '--format=ndjson',
        '--request-id',
        'speech.no-setup',
      ],
      {
        env: {
          JOY_MEDIA_SPEECH_STT_MODEL_PATH: '',
          JOY_MEDIA_SPEECH_SCRIPT_DIR: '',
          JOY_MEDIA_SPEECH_STT_PYTHON: '',
        },
      },
    );
    expect(result.code).toBe(1);
    const events = result.ndjson<{ type: string; error?: { code: string } }>();
    expect(events.at(-1)).toMatchObject({ type: 'failed', error: { code: 'SETUP_REQUIRED' } });
    expect(existsSync(outputPath)).toBe(false);
  }, 60000);

  it.each(['worker', 'studio', 'speech'] as const)(
    '%s lists installed MIT speech presets via --format=json and --format=ndjson and rejects unsupported flags',
    async (entry) => {
      const presetsDir = sandbox.path('presets');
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
      const prefix = entry === 'speech' ? ['speech'] : [entry, 'speech'];

      const listed = await sandbox.run(
        [
          ...prefix,
          'presets',
          '--language',
          'fa-IR',
          '--format=json',
          '--request-id',
          'speech.presets.fa',
        ],
        { env: { JOY_MEDIA_SPEECH_PRESETS_DIR: presetsDir } },
      );
      expect(listed.code).toBe(0);
      expect(listed.stderr).toBe('');
      expect(listed.json()).toMatchObject({
        schemaVersion: 1,
        requestId: 'speech.presets.fa',
        ok: true,
        exitCode: 0,
        result: {
          schemaVersion: 1,
          kind: 'speech-presets-list',
          total: 1,
          ready: 1,
          voices: [
            {
              id: 'hadi-persian',
              modelId: 'chatterbox-fa',
              language: 'fa-IR',
              license: 'MIT',
              commercialAllowed: true,
              requiresReferenceAudio: false,
              ready: true,
            },
          ],
        },
      });
      expect(listed.stdout).not.toContain(presetsDir);

      const streamed = await sandbox.run(
        [...prefix, 'presets', '--format=ndjson', '--request-id', 'speech.presets.ndjson'],
        { env: { JOY_MEDIA_SPEECH_PRESETS_DIR: presetsDir } },
      );
      expect(streamed.code).toBe(0);
      const events = streamed.ndjson<{
        type: string;
        result?: { kind?: string; total?: number; ready?: number };
      }>();
      expect(events.at(-1)).toMatchObject({
        type: 'completed',
        result: { kind: 'speech-presets-list', total: 2, ready: 2 },
      });

      const rejected = await sandbox.run(
        [
          ...prefix,
          'presets',
          '--output',
          sandbox.path('should-not-create.wav'),
          '--format=json',
          '--request-id',
          'speech.presets.bad-flag',
        ],
        { env: { JOY_MEDIA_SPEECH_PRESETS_DIR: presetsDir } },
      );
      expect(rejected.code).toBe(2);
      expect(rejected.json()).toMatchObject({
        schemaVersion: 1,
        requestId: 'speech.presets.bad-flag',
        ok: false,
        exitCode: 2,
        error: { code: 'USAGE' },
      });
    },
    60000,
  );
});
