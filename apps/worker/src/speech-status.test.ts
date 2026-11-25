import { describe, expect, it } from 'vitest';
import { createSpeechStatusV1, speechStatusSummaryLines } from './speech-status.js';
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
    expect(JSON.stringify(status)).toContain('CC-BY-NC-4.0');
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
});
