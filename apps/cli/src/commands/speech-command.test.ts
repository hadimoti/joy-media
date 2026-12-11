import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  SqliteProjectHeadStore,
  readSavedProjectHead,
} from '@joy-media/project-persistence/desktop';
import { emptyLookInstancesDocument, rational } from '@joy-media/project-schema';
import { parseStudioEditArguments } from '../cli.js';
import { withStructuredCliOutput } from '../utils/logger.js';
import { handleCaptionCommand } from './caption-cmd.js';
import { handleWorkerCommand } from './worker-cmd.js';
import { handleSpeechCommand } from './speech-command.js';
import {
  buildEvaluationReferenceWav,
  HUMAN_TIMED_SPEECH_EVAL_FIXTURES,
  transcribeWithConfiguredApi,
} from './speech-evaluation.js';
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

function seedAudioProject(
  databasePath: string,
  projectId: string,
  assetId: string,
  wavBytes: Buffer,
) {
  const now = new Date('2026-12-09T11:00:00.000Z').toISOString();
  const sha256 = createHash('sha256').update(wavBytes).digest('hex');
  const originalsDir = join(root, 'media', 'originals');
  mkdirSync(originalsDir, { recursive: true });
  const originalPath = join(originalsDir, `${sha256}.bin`);
  writeFileSync(originalPath, wavBytes);

  const frameRate = rational(30000, 1001);
  const store = new SqliteProjectHeadStore(databasePath);
  try {
    store.commit({
      projectId,
      requestKey: `seed-${projectId}`,
      expectedRevision: null,
      policyDigest: 'seed-policy',
      operationDigest: `seed-${projectId}`,
      bundle: {
        timeline: {
          schemaVersion: 0,
          id: projectId,
          rootCompositionId: 'comp-main',
          compositions: {
            'comp-main': {
              id: 'comp-main',
              name: 'Main',
              width: 1920,
              height: 1080,
              frameRate,
              durationUs: 10_000_000,
              tracks: [
                {
                  id: 'Audio-1',
                  kind: 'video',
                  family: 'audio',
                  name: 'Audio 1',
                  order: 0,
                  enabled: true,
                  clips: [
                    {
                      id: 'clip-audio-1',
                      kind: 'video',
                      assetId,
                      startUs: 0,
                      durationUs: 4_800_000,
                      sourceInUs: 0,
                    },
                  ],
                },
              ],
            },
          },
        },
        visual: {
          schemaVersion: 1,
          id: projectId,
          title: 'Speech Eval Project',
          createdAt: now,
          updatedAt: now,
          rootCompositionId: 'comp-main',
          settings: { defaultLocale: 'en-US' },
          compositions: {
            'comp-main': {
              id: 'comp-main',
              name: 'Main',
              width: 1920,
              height: 1080,
              pixelAspectRatio: { num: 1, den: 1 },
              frameRate,
              durationUs: 10_000_000,
              background: '#000000',
              tracks: [
                {
                  id: 'Audio-1',
                  kind: 'audio',
                  family: 'audio',
                  name: 'Audio 1',
                  order: 0,
                  enabled: true,
                  locked: false,
                  clips: [
                    {
                      id: 'clip-audio-1',
                      kind: 'video',
                      assetId,
                      startUs: 0,
                      durationUs: 4_800_000,
                      sourceInUs: 0,
                    },
                  ],
                },
              ],
            },
          },
          assets: {
            [assetId]: {
              id: assetId,
              kind: 'audio',
              displayName: 'speech-fixture.wav',
              sha256,
              bytes: wavBytes.byteLength,
              descriptor: { mimeType: 'audio/wav', durationUs: 4_800_000 },
            },
          },
          variables: {},
          markers: [],
          visualObjects: {},
          captionDocuments: {},
          pluginData: {},
        },
        lookInstances: emptyLookInstancesDocument(projectId),
      },
    });
  } finally {
    store.close();
  }

  const db = new DatabaseSync(databasePath);
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS local_assets (
      asset_id TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      display_name TEXT NOT NULL,
      sha256 TEXT NOT NULL,
      bytes INTEGER NOT NULL,
      stored_path TEXT,
      created_at TEXT NOT NULL,
      descriptor_json TEXT,
      internal INTEGER NOT NULL DEFAULT 0
    )`);
    db.prepare(
      `INSERT INTO local_assets (asset_id, kind, display_name, sha256, bytes, stored_path, created_at, descriptor_json, internal)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0)`,
    ).run(
      assetId,
      'audio',
      'speech-fixture.wav',
      sha256,
      wavBytes.byteLength,
      originalPath,
      now,
      JSON.stringify({ mimeType: 'audio/wav', durationUs: 4_800_000 }),
    );
  } finally {
    db.close();
  }
}

describe('SOUND-02-T3 configured STT, bilingual SOUND-01 captions & WER/edge evaluation', () => {
  it('runs consented user-API STT (EN & FA ZWNJ) and wires SOUND-01 LTR/RTL caption tracks readable by caption cmd', async () => {
    const databasePath = join(root, 'projects.sqlite3');
    const wavFa = buildEvaluationReferenceWav(HUMAN_TIMED_SPEECH_EVAL_FIXTURES['fa-IR']);
    seedAudioProject(databasePath, 'proj-bilingual', 'asset-fa-1', wavFa);

    const sttRequests: Array<{
      url: string | undefined;
      auth: string | undefined;
      bodyPreview: string;
    }> = [];
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
      req.on('end', () => {
        const raw = Buffer.concat(chunks);
        const bodyPreview = raw.toString('utf8');
        sttRequests.push({
          url: req.url,
          auth: req.headers.authorization,
          bodyPreview,
        });
        const isPersian =
          bodyPreview.includes('\r\nfa\r\n') || bodyPreview.includes('name="language"\r\n\r\nfa');
        const fixture = isPersian
          ? HUMAN_TIMED_SPEECH_EVAL_FIXTURES['fa-IR']
          : HUMAN_TIMED_SPEECH_EVAL_FIXTURES['en-US'];
        res.statusCode = 200;
        res.setHeader('content-type', 'application/json');
        res.end(
          JSON.stringify({
            text: fixture.sentence,
            language: isPersian ? 'fa' : 'en',
            words: fixture.words.map((word) => ({
              word: word.text,
              start: word.startUs / 1_000_000,
              end: word.endUs / 1_000_000,
              confidence: 0.96,
            })),
          }),
        );
      });
    });

    await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('Expected TCP port');
    const baseUrl = `http://127.0.0.1:${address.port}/v1`;

    try {
      // Enforce explicit consent before configured-API STT
      const noConsentRecords: unknown[] = [];
      const noConsentCode = await withStructuredCliOutput(
        { diagnostics: false, emit: (r) => noConsentRecords.push(r) },
        () =>
          handleSpeechCommand(['transcribe'], {
            ...parseStudioEditArguments([], []).flags,
            json: true,
            sqlitePath: databasePath,
            project: 'proj-bilingual',
            asset: 'asset-fa-1',
            language: 'fa-IR',
            baseUrl,
            output: join(root, 'denied-transcript.json'),
          }),
      );
      expect(noConsentCode).toBe(1);
      expect(noConsentRecords).toEqual([
        expect.objectContaining({ error: expect.objectContaining({ code: 'CONSENT_DENIED' }) }),
      ]);
      expect(sttRequests).toHaveLength(0);

      // Configured-API STT -> word-timed Persian transcript JSON with ZWNJ preserved
      const sttRecords: unknown[] = [];
      const sttOutPath = join(root, 'fa-transcript.json');
      const sttCode = await withStructuredCliOutput(
        { diagnostics: false, emit: (r) => sttRecords.push(r) },
        () =>
          handleSpeechCommand(['transcribe'], {
            ...parseStudioEditArguments([], []).flags,
            json: true,
            sqlitePath: databasePath,
            project: 'proj-bilingual',
            asset: 'asset-fa-1',
            language: 'fa-IR',
            baseUrl,
            apiKey: 'stt-loopback-token',
            consent: true,
            output: sttOutPath,
          }),
      );
      expect(sttCode).toBe(0);
      expect(sttRequests[0]?.auth).toBe('Bearer stt-loopback-token');
      const savedTranscript = JSON.parse(readFileSync(sttOutPath, 'utf8')) as {
        words: Array<{ text: string; startUs: number; endUs: number }>;
      };
      expect(savedTranscript.words.some((w) => w.text.includes('\u200C'))).toBe(true);

      // Wire Persian RTL SOUND-01 caption track from configured-API STT
      const faCaptionRecords: unknown[] = [];
      const faCaptionCode = await withStructuredCliOutput(
        { diagnostics: false, emit: (r) => faCaptionRecords.push(r) },
        () =>
          handleSpeechCommand(['captions'], {
            ...parseStudioEditArguments([], []).flags,
            json: true,
            sqlitePath: databasePath,
            project: 'proj-bilingual',
            asset: 'asset-fa-1',
            language: 'fa-IR',
            baseUrl,
            consent: true,
            idempotencyKey: 'cap-fa-1',
          }),
      );
      expect(faCaptionCode).toBe(0);
      const faCaptionResult = faCaptionRecords[0] as {
        direction: string;
        clipId: string;
        documentId: string;
        cueCount: number;
      };
      expect(faCaptionResult.direction).toBe('rtl');
      expect(faCaptionResult.cueCount).toBeGreaterThanOrEqual(1);

      // Also wire English LTR caption track from transcript JSON (--input) onto the same project!
      const enTranscriptPath = join(root, 'en-transcript.json');
      writeFileSync(
        enTranscriptPath,
        JSON.stringify({
          language: 'en-US',
          words: HUMAN_TIMED_SPEECH_EVAL_FIXTURES['en-US'].words,
          speakers: [],
          provenance: {
            providerId: 'local',
            modelId: 'faster-whisper-large-v3-turbo',
            createdAt: new Date().toISOString(),
          },
        }),
      );
      const enCaptionRecords: unknown[] = [];
      const enCaptionCode = await withStructuredCliOutput(
        { diagnostics: false, emit: (r) => enCaptionRecords.push(r) },
        () =>
          handleSpeechCommand(['captions'], {
            ...parseStudioEditArguments([], []).flags,
            json: true,
            sqlitePath: databasePath,
            project: 'proj-bilingual',
            language: 'en-US',
            input: enTranscriptPath,
            idempotencyKey: 'cap-en-2',
          }),
      );
      expect(enCaptionCode).toBe(0);
      const enCaptionResult = enCaptionRecords[0] as {
        direction: string;
        clipId: string;
        documentId: string;
      };
      expect(enCaptionResult.direction).toBe('ltr');

      // Reopen project head & verify caption-cmd cues + SRT export work on both bilingual tracks
      const reopened = readSavedProjectHead(databasePath, 'proj-bilingual');
      expect(reopened?.bundle.visual.captionDocuments[faCaptionResult.documentId]?.direction).toBe(
        'rtl',
      );
      expect(reopened?.bundle.visual.captionDocuments[enCaptionResult.documentId]?.direction).toBe(
        'ltr',
      );

      const faSrtPath = join(root, 'fa-out.srt');
      const srtCode = await withStructuredCliOutput(
        { diagnostics: false, emit: () => undefined },
        () =>
          handleCaptionCommand(['export'], {
            ...parseStudioEditArguments([], []).flags,
            json: true,
            sqlitePath: databasePath,
            project: 'proj-bilingual',
            clip: faCaptionResult.clipId,
            output: faSrtPath,
          }),
      );
      expect(srtCode).toBe(0);
      const srtText = readFileSync(faSrtPath, 'utf8');
      expect(srtText).toContain('می‌روم');
      expect(srtText).toContain('نرم‌افزار');

      const enVttPath = join(root, 'en-out.vtt');
      const vttCode = await withStructuredCliOutput(
        { diagnostics: false, emit: () => undefined },
        () =>
          handleCaptionCommand(['export'], {
            ...parseStudioEditArguments([], []).flags,
            json: true,
            sqlitePath: databasePath,
            project: 'proj-bilingual',
            clip: enCaptionResult.clipId,
            output: enVttPath,
          }),
      );
      expect(vttCode).toBe(0);
      expect(readFileSync(enVttPath, 'utf8')).toContain('Welcome to JOY Studio');
    } finally {
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    }
  });

  it('evaluates EN & FA (ZWNJ) WER, word-edge boundary error, threshold failures, and unavailable runtime diagnostics', async () => {
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
      req.on('end', () => {
        const bodyPreview = Buffer.concat(chunks).toString('utf8');
        const isPersian = bodyPreview.includes('name="language"\r\n\r\nfa');
        const fixture = isPersian
          ? HUMAN_TIMED_SPEECH_EVAL_FIXTURES['fa-IR']
          : HUMAN_TIMED_SPEECH_EVAL_FIXTURES['en-US'];
        res.statusCode = 200;
        res.setHeader('content-type', 'application/json');
        res.end(
          JSON.stringify({
            text: fixture.sentence,
            language: isPersian ? 'fa' : 'en',
            words: fixture.words.map((word) => ({
              word: word.text,
              // Deterministic 35ms/45ms jitter strictly inside thresholds without overlapping adjacent tokens
              start: (word.startUs + 35_000) / 1_000_000,
              end: (word.endUs + 45_000) / 1_000_000,
            })),
          }),
        );
      });
    });

    await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('Expected TCP port');
    const baseUrl = `http://127.0.0.1:${address.port}/v1`;

    try {
      // EN evaluation pass
      const enReportPath = join(root, 'eval-en.json');
      const enRecords: unknown[] = [];
      const enCode = await withStructuredCliOutput(
        { diagnostics: false, emit: (r) => enRecords.push(r) },
        () =>
          handleSpeechCommand(['evaluate'], {
            ...parseStudioEditArguments([], []).flags,
            json: true,
            language: 'en-US',
            baseUrl,
            consent: true,
            output: enReportPath,
          }),
      );
      expect(enCode).toBe(0);
      expect(existsSync(enReportPath)).toBe(true);
      expect(enRecords[0]).toMatchObject({
        status: 'evaluated',
        language: 'en-US',
        route: 'configured-api',
        passed: true,
        metrics: {
          wer: 0,
          maxEdgeErrorMs: 45,
          zwnjPreservationRate: 1,
        },
        checks: {
          werPassed: true,
          meanEdgePassed: true,
          peakEdgePassed: true,
          zwnjPassed: true,
        },
      });

      // FA ZWNJ evaluation pass
      const faReportPath = join(root, 'eval-fa.json');
      const faRecords: unknown[] = [];
      const faCode = await withStructuredCliOutput(
        { diagnostics: false, emit: (r) => faRecords.push(r) },
        () =>
          handleSpeechCommand(['evaluate'], {
            ...parseStudioEditArguments([], []).flags,
            json: true,
            language: 'fa-IR',
            baseUrl,
            consent: true,
            output: faReportPath,
          }),
      );
      expect(faCode).toBe(0);
      expect(faRecords[0]).toMatchObject({
        status: 'evaluated',
        language: 'fa-IR',
        passed: true,
        metrics: {
          wer: 0,
          zwnjExpectedTokens: 3,
          zwnjPreservedTokens: 3,
          zwnjPreservationRate: 1,
          maxEdgeErrorMs: 45,
        },
      });

      // Threshold failure: excessive WER + ZWNJ stripped + 600ms boundary drift
      const badHypPath = join(root, 'bad-fa-hyp.json');
      writeFileSync(
        badHypPath,
        JSON.stringify({
          language: 'fa-IR',
          hypothesisWords: HUMAN_TIMED_SPEECH_EVAL_FIXTURES['fa-IR'].words.map((word) => ({
            text: word.text.replace(/\u200C/gu, ''), // drop ZWNJ
            startUs: word.startUs + 600_000,
            endUs: word.endUs + 600_000,
          })),
        }),
      );
      const badRecords: unknown[] = [];
      const badCode = await withStructuredCliOutput(
        { diagnostics: false, emit: (r) => badRecords.push(r) },
        () =>
          handleSpeechCommand(['evaluate'], {
            ...parseStudioEditArguments([], []).flags,
            json: true,
            language: 'fa-IR',
            input: badHypPath,
          }),
      );
      expect(badCode).toBe(1);
      expect(badRecords[0]).toMatchObject({
        status: 'evaluated',
        route: 'external-hypothesis',
        passed: false,
        checks: {
          werPassed: false,
          meanEdgePassed: false,
          peakEdgePassed: false,
          zwnjPassed: false,
        },
      });

      // Unavailable local runtime diagnostic with zero silent cloud fallback
      const unavailPath = join(root, 'eval-unavailable.json');
      const unavailRecords: unknown[] = [];
      const unavailCode = await withStructuredCliOutput(
        { diagnostics: false, emit: (r) => unavailRecords.push(r) },
        () =>
          handleSpeechCommand(['evaluate'], {
            ...parseStudioEditArguments([], []).flags,
            json: true,
            language: 'fa-IR',
            output: unavailPath,
          }),
      );
      expect(unavailCode).toBe(1);
      expect(existsSync(unavailPath)).toBe(true);
      expect(unavailRecords[0]).toMatchObject({
        status: 'runtime-unavailable',
        route: 'unavailable',
        passed: false,
        unavailableRuntime: {
          code: 'SETUP_REQUIRED',
          fallbackBehavior: 'none-zero-silent-cloud-fallback',
          sttReady: false,
        },
      });
    } finally {
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    }
  });

  it('supports same-key caption replay with expectedRevision, honors injected availability, rejects invalid/symlink inputs, and places configured TTS', async () => {
    const databasePath = join(root, 'projects.sqlite3');
    const wavEn = buildEvaluationReferenceWav(HUMAN_TIMED_SPEECH_EVAL_FIXTURES['en-US']);
    seedAudioProject(databasePath, 'proj-r2-cli', 'asset-en-1', wavEn);
    const initialHead = readSavedProjectHead(databasePath, 'proj-r2-cli');
    expect(initialHead).toBeDefined();
    const rev0 = initialHead!.revision;

    const transcriptPath = join(root, 'replay-en.json');
    writeFileSync(
      transcriptPath,
      JSON.stringify({
        language: 'en-US',
        words: HUMAN_TIMED_SPEECH_EVAL_FIXTURES['en-US'].words,
        speakers: [],
        provenance: {
          providerId: 'local',
          modelId: 'faster-whisper-large-v3-turbo',
          createdAt: new Date().toISOString(),
        },
      }),
    );

    // 1. Caption placement + same-key replay with original expectedRevision r0
    const cap1Records: unknown[] = [];
    const cap1Code = await withStructuredCliOutput(
      { diagnostics: false, emit: (r) => cap1Records.push(r) },
      () =>
        handleSpeechCommand(['captions'], {
          ...parseStudioEditArguments([], []).flags,
          json: true,
          sqlitePath: databasePath,
          project: 'proj-r2-cli',
          language: 'en-US',
          expectedRevision: rev0,
          bundle: transcriptPath,
          idempotencyKey: 'cap-replay-key-1',
        }),
    );
    expect(cap1Code).toBe(0);
    const firstCap = cap1Records[0] as {
      resultingRevision: string;
      clipId: string;
      documentId: string;
      replayed: boolean;
    };
    expect(firstCap.replayed).toBe(false);

    const replayRecords: unknown[] = [];
    const replayCode = await withStructuredCliOutput(
      { diagnostics: false, emit: (r) => replayRecords.push(r) },
      () =>
        handleSpeechCommand(['captions'], {
          ...parseStudioEditArguments([], []).flags,
          json: true,
          sqlitePath: databasePath,
          project: 'proj-r2-cli',
          language: 'en-US',
          expectedRevision: rev0,
          bundle: transcriptPath,
          idempotencyKey: 'cap-replay-key-1',
        }),
    );
    expect(replayCode).toBe(0);
    expect(replayRecords[0]).toMatchObject({
      resultingRevision: firstCap.resultingRevision,
      clipId: firstCap.clipId,
      documentId: firstCap.documentId,
      replayed: true,
    });

    // Reusing same idempotencyKey with a conflicting expectedRevision or payload must reject cleanly
    const conflictRecords: unknown[] = [];
    const conflictCode = await withStructuredCliOutput(
      { diagnostics: false, emit: (r) => conflictRecords.push(r) },
      () =>
        handleSpeechCommand(['captions'], {
          ...parseStudioEditArguments([], []).flags,
          json: true,
          sqlitePath: databasePath,
          project: 'proj-r2-cli',
          language: 'en-US',
          expectedRevision: 'revision-wrong-base',
          bundle: transcriptPath,
          idempotencyKey: 'cap-replay-key-1',
        }),
    );
    expect(conflictCode).toBe(1);
    expect(conflictRecords[0]).toMatchObject({
      error: { code: 'PROJECT_HEAD_REQUEST_CONFLICT' },
    });

    // 2. Non-regular / malformed / symlink inputs fail fast before worker dispatch
    const badDir = join(root, 'not-a-file');
    mkdirSync(badDir);
    const badFileCapRecords: unknown[] = [];
    const badFileCapCode = await withStructuredCliOutput(
      { diagnostics: false, emit: (r) => badFileCapRecords.push(r) },
      () =>
        handleSpeechCommand(['captions'], {
          ...parseStudioEditArguments([], []).flags,
          json: true,
          sqlitePath: databasePath,
          project: 'proj-r2-cli',
          language: 'en-US',
          bundle: badDir,
        }),
    );
    expect(badFileCapCode).toBe(1);
    expect(badFileCapRecords[0]).toMatchObject({
      error: { code: 'INCOMPATIBLE_REQUEST' },
    });

    const malformedAudio = join(root, 'not-a-wav.wav');
    writeFileSync(malformedAudio, 'THIS IS NOT RIFF WAVE DATA');
    const badEvalFixture = join(root, 'bad-eval-audio.json');
    writeFileSync(badEvalFixture, JSON.stringify({ language: 'en-US', audioPath: malformedAudio }));
    const badWavEvalRecords: unknown[] = [];
    const badWavEvalCode = await withStructuredCliOutput(
      { diagnostics: false, emit: (r) => badWavEvalRecords.push(r) },
      () =>
        handleSpeechCommand(
          ['evaluate'],
          {
            ...parseStudioEditArguments([], []).flags,
            json: true,
            language: 'en-US',
            bundle: badEvalFixture,
          },
          {
            availability: () => ({
              transcribe: {
                runner: { command: process.execPath, prefixArgs: ['-e', 'process.exit(99)'] },
                modelPath: root,
                scriptPath: 'transcribe.py',
              },
              synthesis: {},
            }),
          },
        ),
    );
    expect(badWavEvalCode).toBe(1);
    expect(badWavEvalRecords[0]).toMatchObject({
      error: { code: 'INCOMPATIBLE_REQUEST' },
    });

    // Conditional symlink test when OS allows non-admin symlinks
    const symlinkTarget = join(root, 'sym-eval-audio.wav');
    let symlinkCreated = false;
    try {
      symlinkSync(malformedAudio, symlinkTarget);
      symlinkCreated = true;
    } catch {
      symlinkCreated = false;
    }
    if (symlinkCreated) {
      const symEvalJson = join(root, 'sym-eval.json');
      writeFileSync(symEvalJson, JSON.stringify({ language: 'en-US', audioPath: symlinkTarget }));
      const symRecords: unknown[] = [];
      const symCode = await withStructuredCliOutput(
        { diagnostics: false, emit: (r) => symRecords.push(r) },
        () =>
          handleSpeechCommand(
            ['evaluate'],
            {
              ...parseStudioEditArguments([], []).flags,
              json: true,
              language: 'en-US',
              bundle: symEvalJson,
            },
            {
              availability: () => ({
                transcribe: {
                  runner: { command: process.execPath, prefixArgs: ['-e', 'process.exit(99)'] },
                  modelPath: root,
                  scriptPath: 'transcribe.py',
                },
                synthesis: {},
              }),
            },
          ),
      );
      expect(symCode).toBe(1);
      expect(symRecords[0]).toMatchObject({ error: { code: 'INCOMPATIBLE_REQUEST' } });

      const symBundleLink = join(root, 'sym-bundle.json');
      symlinkSync(symEvalJson, symBundleLink);
      const symBundleRecords: unknown[] = [];
      const symBundleCode = await withStructuredCliOutput(
        { diagnostics: false, emit: (r) => symBundleRecords.push(r) },
        () =>
          handleSpeechCommand(['evaluate'], {
            ...parseStudioEditArguments([], []).flags,
            json: true,
            language: 'en-US',
            bundle: symBundleLink,
          }),
      );
      expect(symBundleCode).toBe(1);
      expect(symBundleRecords[0]).toMatchObject({ error: { code: 'INCOMPATIBLE_REQUEST' } });
    }

    // 3. Injected services.availability is honored in buildUnavailableRuntimeDiagnostic
    const injectedRecords: unknown[] = [];
    const injectedCode = await withStructuredCliOutput(
      { diagnostics: false, emit: (r) => injectedRecords.push(r) },
      () =>
        handleSpeechCommand(
          ['evaluate'],
          {
            ...parseStudioEditArguments([], []).flags,
            json: true,
            language: 'fa-IR',
          },
          {
            availability: () => ({
              synthesis: {},
              setupRequired: { 'chatterbox-fa': 'CHATTERBOX_FA_CHECKPOINT_MISSING' },
            }),
          },
        ),
    );
    expect(injectedCode).toBe(1);
    expect(injectedRecords[0]).toMatchObject({
      status: 'runtime-unavailable',
      unavailableRuntime: {
        sttReady: false,
        ttsReadyForLanguage: false,
        missingRequirements: expect.arrayContaining([
          expect.stringContaining('CHATTERBOX_FA_CHECKPOINT_MISSING'),
        ]),
      },
    });

    // 4. Configured API fetch catch block scrubs secret tokens
    const sttSecret = 'stt-secret-token-987654';
    await expect(
      transcribeWithConfiguredApi({
        audioWavBytes: wavEn,
        language: 'en-US',
        endpointUrl: 'https://api.example.com/v1',
        modelId: 'whisper-1',
        apiKey: sttSecret,
        consent: true,
        fetchImpl: async () => {
          throw new Error(`request failed with Bearer ${sttSecret} and sk-abcdefghijklmnop`);
        },
      }),
    ).rejects.toMatchObject({
      code: 'NETWORK_ERROR',
      message: expect.not.stringContaining(sttSecret),
    });

    // 5. Configured API synthesis --project placement & fail-fast USAGE on unsupported flags
    const server = createServer((_req, res) => {
      res.statusCode = 200;
      res.setHeader('content-type', 'audio/wav');
      res.end(wavEn);
    });
    await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('Expected TCP port');
    const baseUrl = `http://127.0.0.1:${address.port}/v1`;
    try {
      const badFlagRecords: unknown[] = [];
      const badFlagCode = await withStructuredCliOutput(
        { diagnostics: false, emit: (r) => badFlagRecords.push(r) },
        () =>
          handleSpeechCommand(['synthesize'], {
            ...parseStudioEditArguments([], []).flags,
            json: true,
            language: 'en-US',
            baseUrl,
            consent: true,
            textFile: join(root, 'text.txt'),
            project: 'proj-r2-cli',
            asset: 'asset-en-1',
            output: join(root, 'bad-tts.wav'),
          }),
      );
      expect(badFlagCode).toBe(2);
      expect(badFlagRecords[0]).toMatchObject({ error: { code: 'USAGE' } });

      const ttsPlaceRecords: unknown[] = [];
      const ttsPlaceCode = await withStructuredCliOutput(
        { diagnostics: false, emit: (r) => ttsPlaceRecords.push(r) },
        () =>
          handleSpeechCommand(['synthesize'], {
            ...parseStudioEditArguments([], []).flags,
            json: true,
            sqlitePath: databasePath,
            project: 'proj-r2-cli',
            language: 'en-US',
            baseUrl,
            consent: true,
            textFile: join(root, 'text.txt'),
            idempotencyKey: 'tts-place-key-1',
            output: join(root, 'placed-tts.wav'),
          }),
      );
      expect(ttsPlaceCode).toBe(0);
      expect(ttsPlaceRecords[0]).toMatchObject({
        operation: 'synthesize',
        route: 'configured-api',
        placement: {
          projectId: 'proj-r2-cli',
          trackId: 'Audio-2',
        },
      });
    } finally {
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    }
  });
});
