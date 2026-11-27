import { existsSync, writeFileSync } from 'node:fs';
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
});
