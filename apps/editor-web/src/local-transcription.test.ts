import { describe, expect, it, vi } from 'vitest';
import { ProviderUnavailableError } from '@joy-media/provider-sdk';
import type { BrowserControlPlaneClient } from './control-plane-client.js';
import { transcribeReferenceCaption } from './local-transcription.js';
import { DesktopSpeechError } from './local-media-client.js';
import { buildSpeechCaptionCues } from './speech-caption-cues.js';
import { placeTranscriptOnTimeline } from './caption-transcript-timing.js';

const LONG_SPEECH = {
  'en-US': [
    'This',
    'long',
    'English',
    'sentence',
    'keeps',
    'its',
    'measured',
    'word',
    'timings',
    'while',
    'the',
    'caption',
    'builder',
    'makes',
    'shorter',
    'editable',
    'cues',
    'for',
    'reading',
    'comfortably.',
  ],
  'fa-IR': [
    'این',
    'یک',
    'گفتار',
    'فارسی',
    'بلند',
    'است',
    'که',
    'برای',
    'آزمایش',
    'می',
    'باشد',
    'و',
    'ادامه',
    'خواهد',
    'داشت',
    'امروز',
    'با',
    'زمان‌بندی',
    'کلمه‌ای.',
  ],
} as const;

describe('transcribeReferenceCaption (live + fixture fallback)', () => {
  it.each(['SETUP_REQUIRED', 'SOURCE_UNAVAILABLE'] as const)(
    'does not change byte sources on %s when fallback is disabled',
    async (code) => {
      const failure = new DesktopSpeechError(code, 'synthetic worker failure');
      const loadMedia = vi.fn(async () => ({ media: new Blob(['synthetic']) }));
      const transcribeSpeech = vi.fn();
      const client = {
        runLocalTranscription: vi.fn().mockRejectedValue(failure),
        transcribeSpeech,
      } as unknown as BrowserControlPlaneClient;
      await expect(
        transcribeReferenceCaption('caption', 'en-US', client, {
          workerRequest: {
            projectId: 'project',
            assetId: 'asset',
            request: {
              schemaVersion: 1,
              language: 'en-US',
              modelId: 'faster-whisper-large-v3-turbo',
            },
          },
          allowUnverifiedFallback: false,
          loadMedia,
        }),
      ).rejects.toBe(failure);
      expect(loadMedia).not.toHaveBeenCalled();
      expect(transcribeSpeech).not.toHaveBeenCalled();
    },
  );

  it('requires a worker request when fallback is disabled', async () => {
    const transcribeSpeech = vi.fn();
    const client = { transcribeSpeech } as unknown as BrowserControlPlaneClient;
    await expect(
      transcribeReferenceCaption('caption', 'en-US', client, {
        allowUnverifiedFallback: false,
        media: new Blob(['synthetic']),
      }),
    ).rejects.toThrow('worker transcription request is required');
    expect(transcribeSpeech).not.toHaveBeenCalled();
  });

  it.each(['en-US', 'fa-IR'] as const)(
    'turns the segment-wide %s worker result into measured editable cues',
    async (language) => {
      const words = LONG_SPEECH[language].map((text, index) => ({
        text,
        startUs: index * 500_000,
        endUs: index * 500_000 + 420_000,
      }));
      const loadMedia = vi.fn(async () => ({
        media: new Blob(['local speech']),
        mediaType: 'audio/wav',
      }));
      const client = {
        async runLocalTranscription() {
          return {
            language,
            words,
            speakers: [],
            provenance: {
              providerId: 'local',
              modelId: 'faster-whisper-large-v3-turbo',
              createdAt: '2026-11-23T00:00:00.000Z',
            },
          };
        },
      } as unknown as BrowserControlPlaneClient;

      const transcript = await transcribeReferenceCaption(`caption-${language}`, language, client, {
        workerRequest: {
          projectId: 'project-1',
          assetId: 'asset-1',
          request: { schemaVersion: 1, language, modelId: 'faster-whisper-large-v3-turbo' },
        },
        loadMedia,
      });
      expect(transcript.segments).toHaveLength(1);

      const placed = placeTranscriptOnTimeline(transcript, {
        offsetUs: 2_000_000,
        sourceInUs: 0,
        durationUs: 6_000_000,
        playbackRate: 2,
      });
      const document = buildSpeechCaptionCues(placed);

      expect(document.segments.length).toBeGreaterThan(1);
      expect(document.words).toBe(placed.words);
      expect(Object.values(document.words).every((word) => !('confidence' in word))).toBe(true);
      expect(document.segments.flatMap(({ wordIds }) => wordIds)).toEqual(
        Object.keys(placed.words),
      );
      for (const segment of document.segments) {
        const first = document.words[segment.wordIds[0]!]!;
        const last = document.words[segment.wordIds.at(-1)!]!;
        expect(segment.startUs).toBe(first.startUs);
        expect(segment.endUs).toBe(last.endUs);
      }
      expect(loadMedia).not.toHaveBeenCalled();
    },
  );

  it.each(['en-US', 'fa-IR'] as const)(
    'turns the segment-wide %s loopback fallback result into measured editable cues',
    async (language) => {
      const words = LONG_SPEECH[language].map((text, index) => ({
        text,
        startUs: index * 500_000,
        endUs: index * 500_000 + 420_000,
      }));
      const client = {
        async runLocalTranscription() {
          throw new DesktopSpeechError('SETUP_REQUIRED', 'Worker speech is not set up');
        },
        async transcribeSpeech() {
          return {
            language,
            words,
            speakers: [],
            provenance: {
              providerId: 'local',
              modelId: 'faster-whisper-large-v3-turbo',
              createdAt: '2026-11-23T00:00:00.000Z',
            },
          };
        },
      } as unknown as BrowserControlPlaneClient;
      const transcript = await transcribeReferenceCaption(`caption-${language}`, language, client, {
        workerRequest: {
          projectId: 'project-1',
          assetId: 'asset-1',
          request: { schemaVersion: 1, language, modelId: 'faster-whisper-large-v3-turbo' },
        },
        loadMedia: async () => ({ media: new Blob(['local speech']), mediaType: 'audio/wav' }),
      });

      expect(transcript.segments).toHaveLength(1);
      const placed = placeTranscriptOnTimeline(transcript, {
        offsetUs: 2_000_000,
        sourceInUs: 0,
        durationUs: 6_000_000,
        playbackRate: 2,
      });
      const document = buildSpeechCaptionCues(placed);

      expect(document.segments.length).toBeGreaterThan(1);
      expect(Object.values(document.words).map(({ text }) => text)).toEqual(LONG_SPEECH[language]);
      expect(Object.values(document.words).every((word) => !('confidence' in word))).toBe(true);
      for (const segment of document.segments) {
        const first = document.words[segment.wordIds[0]!]!;
        const last = document.words[segment.wordIds.at(-1)!]!;
        expect(segment.startUs).toBe(first.startUs);
        expect(segment.endUs).toBe(last.endUs);
      }
    },
  );

  it('uses the live API result when transcription succeeds', async () => {
    const client = {
      async transcribeSpeech() {
        return {
          language: 'fa-IR',
          words: [
            {
              text: 'Live',
              startUs: 0,
              endUs: 500_000,
              confidence: 0.99,
              speakerId: 'speaker-1',
            },
          ],
          speakers: [{ id: 'speaker-1', name: 'Speaker 1' }],
          provenance: {
            providerId: 'joy.faster-whisper',
            modelId: 'faster-whisper-tiny',
            createdAt: '2026-07-23T12:00:00.000Z',
          },
        };
      },
    } as unknown as BrowserControlPlaneClient;

    const document = await transcribeReferenceCaption('caption-fa', 'fa-IR', client);
    expect(document.provenance?.modelId).toBe('faster-whisper-tiny');
    expect(Object.values(document.words).map((word) => word.text)).toEqual(['Live']);
  });

  it('falls back to the fa-IR fixture when the live API fails', async () => {
    const client = {
      async transcribeSpeech() {
        throw new Error('AUTH_REQUIRED');
      },
    } as unknown as BrowserControlPlaneClient;

    const document = await transcribeReferenceCaption('caption-fa', 'fa-IR', client);
    expect(document.language).toBe('fa-IR');
    expect(document.segments).toHaveLength(1);
    expect(Object.values(document.words).map((word) => word.text)).toEqual([
      'سلام',
      'به',
      'استودیوی',
      'جوی',
      'خوش',
      'آمدید',
    ]);
    expect(document.provenance).toMatchObject({
      providerId: 'joy.local-whisper',
      modelId: 'fixture-whisper-fa-v1',
    });
  });

  it('falls back to the English fixture when the live API fails', async () => {
    const client = {
      async transcribeSpeech() {
        throw new Error('offline');
      },
    } as unknown as BrowserControlPlaneClient;

    const document = await transcribeReferenceCaption('caption-en', 'en-US', client);
    expect(document.language).toBe('en-US');
    expect(Object.values(document.words).map((word) => word.text)).toEqual([
      'Welcome',
      'to',
      'the',
      'JOY',
      'Media',
      'studio',
    ]);
    expect(document.provenance).toMatchObject({
      modelId: 'fixture-whisper-en-v1',
    });
  });

  it('never substitutes fixture words when selected media transcription fails', async () => {
    const media = new Blob([new Uint8Array([1, 2, 3])], { type: 'audio/wav' });
    const client = {
      async transcribeSpeech() {
        throw new Error('local Whisper unavailable');
      },
    } as unknown as BrowserControlPlaneClient;

    await expect(
      transcribeReferenceCaption('caption-en', 'en-US', client, { media, mediaType: 'audio/wav' }),
    ).rejects.toThrow(
      'Live transcription could not process the selected media. local Whisper unavailable',
    );
  });

  it('surfaces the local Whisper configuration error for selected media', async () => {
    const media = new Blob([new Uint8Array([1, 2, 3])], { type: 'audio/wav' });
    const client = {
      async transcribeSpeech() {
        throw new Error('Local Whisper is not configured.');
      },
    } as unknown as BrowserControlPlaneClient;

    await expect(
      transcribeReferenceCaption('caption-en', 'en-US', client, { media, mediaType: 'audio/wav' }),
    ).rejects.toThrow('Local Whisper is not configured.');
  });

  it('keeps ProviderUnavailableError typed for callers', () => {
    expect(ProviderUnavailableError.name).toBe('ProviderUnavailableError');
  });

  it('uses first-party speech without loading media', async () => {
    const loadMedia = vi.fn(async () => ({ media: new Blob(['audio']), mediaType: 'audio/wav' }));
    const client = {
      async runLocalTranscription() {
        return {
          sourceInput: {
            version: 1,
            jobId: 'job-1',
            assetId: 'asset-1',
            sha256: 'a'.repeat(64),
            bytes: 10,
          },
          language: 'fa-IR',
          words: [{ text: 'Worker', startUs: 0, endUs: 400_000 }],
          speakers: [],
          provenance: {
            providerId: 'local',
            modelId: 'faster-whisper-large-v3-turbo',
            createdAt: '2026-11-22T00:00:00.000Z',
          },
        };
      },
    } as unknown as BrowserControlPlaneClient;

    const onWorkerSource = vi.fn();
    const document = await transcribeReferenceCaption('caption-fa', 'fa-IR', client, {
      workerRequest: {
        projectId: 'project-1',
        assetId: 'asset-1',
        request: { schemaVersion: 1, language: 'fa-IR', modelId: 'faster-whisper-large-v3-turbo' },
      },
      loadMedia,
      onWorkerSource,
    });

    expect(Object.values(document.words).map((word) => word.text)).toEqual(['Worker']);
    expect(loadMedia).not.toHaveBeenCalled();
    expect(onWorkerSource).toHaveBeenCalledWith(
      expect.objectContaining({ jobId: 'job-1', assetId: 'asset-1' }),
    );
  });

  it('loads media once only when first-party setup is missing', async () => {
    const loadMedia = vi.fn(async () => ({ media: new Blob(['audio']), mediaType: 'audio/wav' }));
    const client = {
      async runLocalTranscription() {
        throw new DesktopSpeechError('SETUP_REQUIRED', 'Worker speech is not set up');
      },
      async transcribeSpeech() {
        return {
          language: 'fa-IR',
          words: [{ text: 'Loopback', startUs: 0, endUs: 400_000 }],
          speakers: [],
          provenance: {
            providerId: 'local',
            modelId: 'faster-whisper-large-v3-turbo',
            createdAt: '2026-11-22T00:00:00.000Z',
          },
        };
      },
    } as unknown as BrowserControlPlaneClient;

    const document = await transcribeReferenceCaption('caption-fa', 'fa-IR', client, {
      workerRequest: {
        projectId: 'project-1',
        assetId: 'asset-1',
        request: { schemaVersion: 1, language: 'fa-IR', modelId: 'faster-whisper-large-v3-turbo' },
      },
      loadMedia,
    });

    expect(Object.values(document.words).map((word) => word.text)).toEqual(['Loopback']);
    expect(loadMedia).toHaveBeenCalledTimes(1);
  });

  it('reports a failing saved endpoint after the fallback the same way the endpoint path always has', async () => {
    const loadMedia = vi.fn(async () => ({ media: new Blob(['audio']), mediaType: 'audio/wav' }));
    const client = {
      async runLocalTranscription() {
        throw new DesktopSpeechError('SETUP_REQUIRED', 'Worker speech is not set up');
      },
      async transcribeSpeech() {
        throw new Error('The local Whisper server could not process the media.');
      },
    } as unknown as BrowserControlPlaneClient;

    await expect(
      transcribeReferenceCaption('caption-en', 'en-US', client, {
        workerRequest: {
          projectId: 'project-1',
          assetId: 'asset-1',
          request: {
            schemaVersion: 1,
            language: 'en-US',
            modelId: 'faster-whisper-large-v3-turbo',
          },
        },
        loadMedia,
      }),
    ).rejects.toThrow(
      'Live transcription could not process the selected media. The local Whisper server could not process the media.',
    );
  });

  it('does not use loopback fallback for a first-party runtime failure', async () => {
    const loadMedia = vi.fn(async () => ({ media: new Blob(['audio']) }));
    const failure = new Error('runtime failure');
    const client = {
      async runLocalTranscription() {
        throw failure;
      },
    } as unknown as BrowserControlPlaneClient;

    await expect(
      transcribeReferenceCaption('caption-fa', 'fa-IR', client, {
        workerRequest: {
          projectId: 'project-1',
          assetId: 'asset-1',
          request: {
            schemaVersion: 1,
            language: 'fa-IR',
            modelId: 'faster-whisper-large-v3-turbo',
          },
        },
        loadMedia,
      }),
    ).rejects.toBe(failure);
    expect(loadMedia).not.toHaveBeenCalled();
  });
});
