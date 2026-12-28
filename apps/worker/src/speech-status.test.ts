import { describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  classifyPersianCheckpointFingerprint,
  createSpeechStatusV1,
  discoverSpeechPresetsFromEnvironment,
  discoverSpeechPresetsV1,
  speechPresetsSummaryLines,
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

  it('reports persianModelSource env vs sibling and includes presets summary in status lines without leaking paths', () => {
    const availability: SpeechAvailability = {
      transcribe: fakeRunner,
      transcribeFa: fakeRunner,
      synthesis: {},
    };
    const presets = {
      total: 2,
      ready: 2,
      voices: [
        {
          id: 'hadi-persian',
          label: 'Hadi Persian (Signature)',
          modelId: 'chatterbox-fa' as const,
          language: 'fa-IR' as const,
          license: 'MIT',
          commercialAllowed: true,
          requiresReferenceAudio: false,
          defaultExaggeration: 0.52,
          ready: true,
        },
        {
          id: 'hadi-english',
          label: 'Hadi English (Signature)',
          modelId: 'chatterbox-en' as const,
          language: 'en-US' as const,
          license: 'MIT',
          commercialAllowed: true,
          requiresReferenceAudio: false,
          defaultExaggeration: 0.5,
          ready: true,
        },
      ],
    };

    const envStatus = createSpeechStatusV1(availability, {
      persianModelSource: 'env',
      presets,
    });
    expect(envStatus.models[0]).toMatchObject({
      persianModelReady: true,
      persianModelSource: 'env',
    });
    expect(envStatus.presets).toEqual(presets);
    const envSummary = speechStatusSummaryLines(envStatus).join('\n');
    expect(envSummary).toContain('Persian fine-tuned model ready (env)');
    expect(envSummary).toContain('Presets: 2/2 MIT voices ready (hadi-persian, hadi-english)');
    expect(envSummary).not.toContain('C:/private');

    const siblingStatus = createSpeechStatusV1(availability, {
      persianModelSource: 'sibling',
    });
    expect(siblingStatus.models[0]).toMatchObject({
      persianModelReady: true,
      persianModelSource: 'sibling',
    });
    expect(siblingStatus.presets).toEqual({ total: 0, ready: 0, voices: [] });
    const siblingSummary = speechStatusSummaryLines(siblingStatus).join('\n');
    expect(siblingSummary).toContain('Persian fine-tuned model ready (sibling)');
    expect(siblingSummary).not.toContain('Presets:');
  });

  it('discovers MIT voice presets from preset_manifest.json with on-disk readiness, language filter, and path privacy', async () => {
    const root = mkdtempSync(join(tmpdir(), 'joy-speech-presets-'));
    try {
      const presetsDir = join(root, 'presets');
      mkdirSync(join(presetsDir, 'chatterbox-fa', 'hadi-persian'), { recursive: true });
      mkdirSync(join(presetsDir, 'chatterbox-fa', 'aria-fa-narrator'), { recursive: true });
      mkdirSync(join(presetsDir, 'chatterbox-en', 'hadi-english'), { recursive: true });

      // conds.pt alone without reference_24k.wav -> ready: false (matches synthesize_chatterbox.py)
      writeFileSync(join(presetsDir, 'chatterbox-fa', 'hadi-persian', 'conds.pt'), 'conds-bytes');
      // Empty conds.pt and no reference_24k.wav -> ready: false
      writeFileSync(join(presetsDir, 'chatterbox-fa', 'aria-fa-narrator', 'conds.pt'), '');
      // reference_24k.wav alone is enough for readiness
      writeFileSync(
        join(presetsDir, 'chatterbox-en', 'hadi-english', 'reference_24k.wav'),
        'wav-bytes',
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
              condsFile: 'chatterbox-fa/hadi-persian/conds.pt',
              defaultExaggeration: 0.52,
            },
            {
              id: 'aria-fa-narrator',
              label: 'Aria Persian Narrator',
              modelId: 'chatterbox-fa',
              language: 'fa-IR',
              license: 'MIT',
              commercialAllowed: true,
              requiresReferenceAudio: false,
              defaultExaggeration: 0.42,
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
            {
              id: '../traversal',
              label: 'Rejected',
              modelId: 'chatterbox-en',
              language: 'en-US',
            },
          ],
        }),
      );

      const all = discoverSpeechPresetsV1({ JOY_MEDIA_SPEECH_PRESETS_DIR: presetsDir });
      expect(all).toEqual({
        schemaVersion: 1,
        kind: 'speech-presets-list',
        total: 3,
        ready: 1,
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
            ready: false,
          },
          {
            id: 'aria-fa-narrator',
            label: 'Aria Persian Narrator',
            modelId: 'chatterbox-fa',
            language: 'fa-IR',
            license: 'MIT',
            commercialAllowed: true,
            requiresReferenceAudio: false,
            defaultExaggeration: 0.42,
            ready: false,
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
            ready: true,
          },
        ],
      });
      expect(JSON.stringify(all)).not.toContain(root);
      expect(JSON.stringify(all)).not.toContain('condsFile');

      const faOnly = discoverSpeechPresetsV1(
        { JOY_MEDIA_SPEECH_PRESETS_DIR: presetsDir },
        { language: 'fa-IR' },
      );
      expect(faOnly.total).toBe(2);
      expect(faOnly.ready).toBe(0);
      expect(faOnly.voices.map((v) => v.id)).toEqual(['hadi-persian', 'aria-fa-narrator']);

      const enOnly = discoverSpeechPresetsV1(
        { JOY_MEDIA_SPEECH_PRESETS_DIR: presetsDir },
        { language: 'en-US' },
      );
      expect(enOnly.total).toBe(1);
      expect(enOnly.ready).toBe(1);
      expect(enOnly.voices.map((v) => v.id)).toEqual(['hadi-english']);

      const lines = speechPresetsSummaryLines(all).join('\n');
      expect(lines).toContain('Local speech presets: 1/3 MIT voices ready');
      expect(lines).toContain('hadi-persian: incomplete');
      expect(lines).toContain('aria-fa-narrator: incomplete');
      expect(lines).toContain('hadi-english: ready');
      expect(lines).not.toContain(root);

      const status = await speechStatusFromEnvironment({
        JOY_MEDIA_SPEECH_PRESETS_DIR: presetsDir,
      });
      expect(status.presets.total).toBe(3);
      expect(status.presets.ready).toBe(1);
      expect(status.models[0]?.persianModelSource).toBeUndefined();
      expect(JSON.stringify(status)).not.toContain(root);

      const envSttStatus = await speechStatusFromEnvironment(
        {
          JOY_MEDIA_SPEECH_PRESETS_DIR: presetsDir,
          JOY_MEDIA_SPEECH_STT_FA_MODEL_PATH: join(root, 'explicit-fa-v2'),
        },
        { availability: { transcribe: fakeRunner, transcribeFa: fakeRunner, synthesis: {} } },
      );
      expect(envSttStatus.models[0]).toMatchObject({
        modelId: 'faster-whisper-large-v3-turbo',
        persianModelReady: true,
        persianModelSource: 'env',
      });
      expect(JSON.stringify(envSttStatus)).not.toContain(root);

      const siblingSttStatus = await speechStatusFromEnvironment(
        {
          JOY_MEDIA_SPEECH_PRESETS_DIR: presetsDir,
          JOY_MEDIA_SPEECH_STT_MODEL_PATH: join(root, 'faster-whisper-large-v3-turbo'),
        },
        { availability: { transcribe: fakeRunner, transcribeFa: fakeRunner, synthesis: {} } },
      );
      expect(siblingSttStatus.models[0]).toMatchObject({
        modelId: 'faster-whisper-large-v3-turbo',
        persianModelReady: true,
        persianModelSource: 'sibling',
      });
      expect(JSON.stringify(siblingSttStatus)).not.toContain(root);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('resolves presets via model dir, sibling chatterbox dir, home fallback, and directory scan without manifest', () => {
    const root = mkdtempSync(join(tmpdir(), 'joy-speech-presets-fallback-'));
    try {
      const modelRoot = join(root, 'models');
      const faModelDir = join(modelRoot, 'chatterbox-persian');
      const presetsDir = join(modelRoot, 'presets');
      mkdirSync(faModelDir, { recursive: true });
      mkdirSync(join(presetsDir, 'chatterbox-fa', 'kian-fa-documentary'), { recursive: true });
      mkdirSync(join(presetsDir, 'chatterbox-en', 'atlas-en-narrator'), { recursive: true });
      mkdirSync(join(presetsDir, 'chatterbox-en', 'INVALID_UPPER'), { recursive: true });
      writeFileSync(join(presetsDir, 'chatterbox-fa', 'kian-fa-documentary', 'conds.pt'), 'ok');
      writeFileSync(
        join(presetsDir, 'chatterbox-en', 'atlas-en-narrator', 'reference_24k.wav'),
        'ok',
      );

      // 1. Directory scan via JOY_MEDIA_SPEECH_MODEL_DIR
      const fromModelDir = discoverSpeechPresetsFromEnvironment({
        JOY_MEDIA_SPEECH_MODEL_DIR: modelRoot,
      });
      expect(fromModelDir).toEqual({
        total: 2,
        ready: 1,
        voices: [
          {
            id: 'kian-fa-documentary',
            label: 'Kian Fa Documentary',
            modelId: 'chatterbox-fa',
            language: 'fa-IR',
            license: 'not-specified',
            commercialAllowed: false,
            requiresReferenceAudio: false,
            ready: false,
          },
          {
            id: 'atlas-en-narrator',
            label: 'Atlas En Narrator',
            modelId: 'chatterbox-en',
            language: 'en-US',
            license: 'not-specified',
            commercialAllowed: false,
            requiresReferenceAudio: false,
            ready: true,
          },
        ],
      });

      // 2. Sibling ../presets of JOY_MEDIA_SPEECH_CHATTERBOX_FA_MODEL_PATH
      const fromSibling = discoverSpeechPresetsFromEnvironment({
        JOY_MEDIA_SPEECH_CHATTERBOX_FA_MODEL_PATH: faModelDir,
      });
      expect(fromSibling.total).toBe(2);
      expect(fromSibling.ready).toBe(1);

      // 3. Home fallback ~/.joy-media/models/speech/presets
      const fakeHome = join(root, 'fake-home');
      const homePresets = join(fakeHome, '.joy-media', 'models', 'speech', 'presets');
      mkdirSync(join(homePresets, 'chatterbox-en', 'nova-en-editorial'), { recursive: true });
      writeFileSync(join(homePresets, 'chatterbox-en', 'nova-en-editorial', 'conds.pt'), 'ok');
      const fromHome = discoverSpeechPresetsFromEnvironment({ HOME: fakeHome });
      expect(fromHome.voices.map((v) => v.id)).toEqual(['nova-en-editorial']);

      // 4. Relative explicit JOY_MEDIA_SPEECH_PRESETS_DIR fails closed without falling back to HOME
      const relativeExplicit = discoverSpeechPresetsFromEnvironment({
        JOY_MEDIA_SPEECH_PRESETS_DIR: 'relative-presets',
        HOME: fakeHome,
      });
      expect(relativeExplicit).toEqual({ total: 0, ready: 0, voices: [] });

      // 5. Malformed or oversized preset_manifest.json fails closed
      writeFileSync(join(homePresets, 'preset_manifest.json'), '{not-valid-json');
      expect(
        discoverSpeechPresetsFromEnvironment({ JOY_MEDIA_SPEECH_PRESETS_DIR: homePresets }),
      ).toEqual({ total: 0, ready: 0, voices: [] });

      writeFileSync(join(homePresets, 'preset_manifest.json'), 'x'.repeat(1024 * 1024 + 16));
      expect(
        discoverSpeechPresetsFromEnvironment({ JOY_MEDIA_SPEECH_PRESETS_DIR: homePresets }),
      ).toEqual({ total: 0, ready: 0, voices: [] });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
