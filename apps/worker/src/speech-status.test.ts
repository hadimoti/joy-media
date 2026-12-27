import { describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  classifyPersianCheckpointFingerprint,
  createSpeechStatusV1,
  speechStatusFromEnvironment,
  speechStatusSummaryLines,
  verifyPersianCheckpointFile,
} from './speech-status.js';
import type { SpeechAvailability, SpeechModelRunner } from './local-speech.js';

const fakeRunner: SpeechModelRunner = {
  runner: { command: 'python', prefixArgs: [] },
  modelPath: 'C:/private/models/secret',
  scriptPath: 'C:/private/scripts/secret.py',
};

describe('standalone speech status descriptor', () => {
  it('reports known local engines unavailable without claiming route, dependency, or license checks', () => {
    const status = createSpeechStatusV1({ synthesis: {} });

    expect(status).toMatchObject({
      schemaVersion: 1,
      kind: 'speech-capability-status',
      scope: 'this-process-only',
      route: { kind: 'local-worker', reachability: 'not-probed', dispatch: 'not-attempted' },
      models: [
        { modelId: 'faster-whisper-large-v3-turbo', operation: 'transcribe', state: 'unavailable' },
        { modelId: 'kokoro-82m', operation: 'synthesize', state: 'unavailable' },
        { modelId: 'chatterbox-en', operation: 'synthesize', state: 'unavailable' },
        { modelId: 'chatterbox-fa', operation: 'synthesize', state: 'unavailable' },
      ],
      licenseReview: 'not-checked',
    });
    expect(JSON.stringify(status)).not.toContain('C:/private');
    expect(status.models[3]).toMatchObject({
      checkpointProvenance: 'not-checked',
      historicalLicense: 'CC-BY-NC-4.0',
      productUsagePolicy: 'general-commercial-mit',
    });
    expect(status.models[3]?.checkpointLicense).toBeUndefined();
  });

  it('distinguishes the pinned fingerprint only when both supplied values match', () => {
    const digest = '6afe503b1b1202633ecaa3bc931358c26769d3532775cd4df1020ff014e53847';
    expect(classifyPersianCheckpointFingerprint(digest, 2143989752)).toBe(
      'matches-pinned-fingerprint',
    );
    expect(classifyPersianCheckpointFingerprint(digest, 2143989751)).toBe('unrecognized');
    expect(classifyPersianCheckpointFingerprint('0'.repeat(64), 2143989752)).toBe('unrecognized');
    expect(classifyPersianCheckpointFingerprint('', 0)).toBe('unrecognized');
  });

  it('distinguishes an absent checkpoint from an unrecognized file without exposing its path', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'joy-persian-checkpoint-'));
    const absent = join(directory, 'missing', 't3_fa_expressive.safetensors');
    const wrongSize = join(directory, 't3_fa_expressive.safetensors');
    try {
      expect(await verifyPersianCheckpointFile(absent)).toBe('missing');
      writeFileSync(wrongSize, 'not the pinned checkpoint');
      expect(await verifyPersianCheckpointFile(wrongSize)).toBe('unrecognized');
      const status = createSpeechStatusV1({ synthesis: {} });
      expect(JSON.stringify(status)).not.toContain(directory);
      expect(status.models[3]?.checkpointLicense).toBeUndefined();
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('does not verify a relative explicit path that the Worker will not select', async () => {
    const status = await speechStatusFromEnvironment({
      JOY_MEDIA_SPEECH_CHATTERBOX_FA_MODEL_PATH: 'relative-checkpoint-folder',
      JOY_MEDIA_SPEECH_MODEL_DIR: join(tmpdir(), 'fallback-checkpoint-folder'),
    });

    expect(status.models[3]?.checkpointProvenance).toBe('not-configured');
    expect(status.models[3]?.checkpointLicense).toBeUndefined();
  });

  it('uses the native Worker preflight result for ready and setup-required models', () => {
    const availability: SpeechAvailability = {
      transcribe: fakeRunner,
      synthesis: { 'kokoro-82m': fakeRunner },
      setupRequired: { 'chatterbox-fa': 'CHATTERBOX_FA_CHECKPOINT_MISSING' },
    };

    const status = createSpeechStatusV1(availability);

    expect(status.models).toMatchObject([
      {
        modelId: 'faster-whisper-large-v3-turbo',
        state: 'preflight-ready',
        dependencyProbe: 'passed',
      },
      { modelId: 'kokoro-82m', state: 'preflight-ready', dependencyProbe: 'passed' },
      { modelId: 'chatterbox-en', state: 'unavailable', dependencyProbe: 'not-confirmed' },
      {
        modelId: 'chatterbox-fa',
        state: 'setup-required',
        reasonCode: 'CHATTERBOX_FA_CHECKPOINT_MISSING',
        dependencyProbe: 'passed',
      },
    ]);
    expect(status.models.every((model) => model.route === 'local-worker')).toBe(true);
  });

  it('gives standalone bundles a specific setup reason when JOY runner scripts are absent', () => {
    const availability = {
      synthesis: {},
      runnerScripts: { transcribe: false, kokoro: false, chatterbox: false },
    } as SpeechAvailability;

    const status = createSpeechStatusV1(availability);

    expect(status.models).toMatchObject([
      { modelId: 'faster-whisper-large-v3-turbo', reasonCode: 'LOCAL_RUNNER_SCRIPT_UNAVAILABLE' },
      { modelId: 'kokoro-82m', reasonCode: 'LOCAL_RUNNER_SCRIPT_UNAVAILABLE' },
      { modelId: 'chatterbox-en', reasonCode: 'LOCAL_RUNNER_SCRIPT_UNAVAILABLE' },
      { modelId: 'chatterbox-fa', reasonCode: 'LOCAL_RUNNER_SCRIPT_UNAVAILABLE' },
    ]);
    expect(status.models.every((model) => model.state === 'unavailable')).toBe(true);
    expect(speechStatusSummaryLines(status).join('\n')).toContain(
      'configure JOY_MEDIA_SPEECH_SCRIPT_DIR with local JOY runner scripts',
    );
    expect(speechStatusSummaryLines(status).join('\n')).not.toContain('C:/private');
    expect(speechStatusSummaryLines(status).join('\n')).toContain(
      'Preflight checks whether local runner scripts, model files and runtime dependencies are discoverable',
    );
  });

  it('reports Persian fine-tuned STT readiness without leaking local paths', () => {
    const availability: SpeechAvailability = {
      transcribe: fakeRunner,
      transcribeFa: fakeRunner,
      synthesis: {},
    };

    const status = createSpeechStatusV1(availability);

    expect(status.models[0]).toMatchObject({
      modelId: 'faster-whisper-large-v3-turbo',
      state: 'preflight-ready',
      persianModelReady: true,
    });
    expect(status.models[0]?.persianOnly).toBeUndefined();
    expect(JSON.stringify(status)).not.toContain('C:/private');
    const summary = speechStatusSummaryLines(status).join('\n');
    expect(summary).toContain('Persian fine-tuned model ready');
    expect(summary).not.toContain('Persian-only');
    expect(summary).toContain('general and commercial use for the MIT checkpoint');
    expect(summary).not.toContain('remains consent-gated personal non-commercial');
  });

  it('notes Persian-only STT when only the Persian fine-tuned runner is configured', () => {
    const availability: SpeechAvailability = {
      transcribeFa: fakeRunner,
      synthesis: {},
    };

    const status = createSpeechStatusV1(availability);

    expect(status.models[0]).toMatchObject({
      modelId: 'faster-whisper-large-v3-turbo',
      state: 'preflight-ready',
      persianModelReady: true,
      persianOnly: true,
    });
    const summary = speechStatusSummaryLines(status).join('\n');
    expect(summary).toContain('Persian-only');
    expect(summary).toContain('Persian fine-tuned model ready');
  });
});
