import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readSync,
  statSync,
  type BigIntStats,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { segmentSourceText } from '@joy-media/captions-core';
import {
  ProjectHeadRequestConflictError,
  ProjectHeadRequestRetiredError,
  readSavedProjectHead,
  SqliteProjectHeadStore,
  StaleProjectHeadError,
  type ProjectHeadReceipt,
} from '@joy-media/project-persistence/desktop';
import {
  addClassicCaptionTimelinePlacement,
  type CaptionDocumentV1,
  type CaptionSegmentV1,
  type CaptionWordV1,
} from '@joy-media/project-schema';
import {
  inspectWavPcmFraming,
  parseSpeechTranscript,
  scrubSpeechSecrets,
  SpeechWorkerError,
  validateConfiguredSpeechEndpoint,
  type SpeechAvailability,
  type SpeechLanguage,
  type SpeechTranscript,
  type SpeechWord,
} from '@joy-media/worker/speech-dispatch';
import {
  speechStatusFromEnvironment,
  type SpeechStatusModelV1,
  type SpeechStatusV1,
} from '@joy-media/worker/speech-status';

const PAUSE_BREAK_US = 600_000;
const SOFT_DURATION_US = 6_000_000;
const MAX_LINE_GRAPHEMES = 42;
const ZWNJ = '\u200C';
const CONFIGURED_STT_MAX_BYTES = 8 * 1024 * 1024;
const CONFIGURED_STT_TIMEOUT_MS = 30_000;
const CAPTION_POLICY_DIGEST = 'joy-media-speech-captions-v1';

export interface TimedReferenceWord {
  readonly text: string;
  readonly startUs: number;
  readonly endUs: number;
}

export interface SpeechEvaluationThresholds {
  readonly maxWer: number;
  readonly maxMeanEdgeErrorMs: number;
  readonly maxPeakEdgeErrorMs: number;
  readonly minZwnjPreservationRate: number;
}

export interface SpeechEvaluationFixture {
  readonly fixtureId: string;
  readonly language: SpeechLanguage;
  readonly sentence: string;
  readonly words: readonly TimedReferenceWord[];
  readonly totalDurationUs: number;
}

export const SPEECH_EVALUATION_THRESHOLDS: Readonly<
  Record<SpeechLanguage, SpeechEvaluationThresholds>
> = {
  'en-US': {
    maxWer: 0.15,
    maxMeanEdgeErrorMs: 150,
    maxPeakEdgeErrorMs: 350,
    minZwnjPreservationRate: 1.0,
  },
  'fa-IR': {
    maxWer: 0.25,
    maxMeanEdgeErrorMs: 200,
    maxPeakEdgeErrorMs: 400,
    minZwnjPreservationRate: 0.9,
  },
};

export const HUMAN_TIMED_SPEECH_EVAL_FIXTURES: Readonly<
  Record<SpeechLanguage, SpeechEvaluationFixture>
> = {
  'en-US': {
    fixtureId: 'human-timed-en-us-v1',
    language: 'en-US',
    sentence: 'Welcome to JOY Studio, our non-linear timeline edits frame by frame.',
    totalDurationUs: 4_800_000,
    words: [
      { text: 'Welcome', startUs: 120_000, endUs: 540_000 },
      { text: 'to', startUs: 560_000, endUs: 710_000 },
      { text: 'JOY', startUs: 740_000, endUs: 1_030_000 },
      { text: 'Studio,', startUs: 1_060_000, endUs: 1_510_000 },
      { text: 'our', startUs: 1_780_000, endUs: 1_960_000 },
      { text: 'non-linear', startUs: 1_990_000, endUs: 2_580_000 },
      { text: 'timeline', startUs: 2_620_000, endUs: 3_090_000 },
      { text: 'edits', startUs: 3_130_000, endUs: 3_490_000 },
      { text: 'frame', startUs: 3_540_000, endUs: 3_920_000 },
      { text: 'by', startUs: 3_950_000, endUs: 4_140_000 },
      { text: 'frame.', startUs: 4_180_000, endUs: 4_650_000 },
    ],
  },
  'fa-IR': {
    fixtureId: 'human-timed-fa-ir-zwnj-v1',
    language: 'fa-IR',
    sentence: 'سلام به جوی استودیو، من امروز می‌روم و نرم‌افزار می‌سازم.',
    totalDurationUs: 4_800_000,
    words: [
      { text: 'سلام', startUs: 100_000, endUs: 470_000 },
      { text: 'به', startUs: 500_000, endUs: 670_000 },
      { text: 'جوی', startUs: 710_000, endUs: 1_010_000 },
      { text: 'استودیو،', startUs: 1_050_000, endUs: 1_590_000 },
      { text: 'من', startUs: 1_850_000, endUs: 2_070_000 },
      { text: 'امروز', startUs: 2_110_000, endUs: 2_540_000 },
      { text: 'می‌روم', startUs: 2_590_000, endUs: 3_130_000 },
      { text: 'و', startUs: 3_160_000, endUs: 3_310_000 },
      { text: 'نرم‌افزار', startUs: 3_360_000, endUs: 4_010_000 },
      { text: 'می‌سازم.', startUs: 4_060_000, endUs: 4_660_000 },
    ],
  },
};

export function getSpeechEvaluationFixture(language: SpeechLanguage): SpeechEvaluationFixture {
  return language === 'fa-IR'
    ? HUMAN_TIMED_SPEECH_EVAL_FIXTURES['fa-IR']
    : HUMAN_TIMED_SPEECH_EVAL_FIXTURES['en-US'];
}

export function getSpeechEvaluationThresholds(
  language: SpeechLanguage,
): SpeechEvaluationThresholds {
  return language === 'fa-IR'
    ? SPEECH_EVALUATION_THRESHOLDS['fa-IR']
    : SPEECH_EVALUATION_THRESHOLDS['en-US'];
}

/** Generate deterministic 24kHz PCM16 mono WAV matching reference word activity envelopes. */
export function buildEvaluationReferenceWav(fixture: SpeechEvaluationFixture): Buffer {
  const sampleRate = 24_000;
  const totalSamples = Math.max(1, Math.round((fixture.totalDurationUs * sampleRate) / 1_000_000));
  const dataBytes = totalSamples * 2;
  const buffer = Buffer.alloc(44 + dataBytes);
  buffer.write('RIFF', 0, 'ascii');
  buffer.writeUInt32LE(36 + dataBytes, 4);
  buffer.write('WAVE', 8, 'ascii');
  buffer.write('fmt ', 12, 'ascii');
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20);
  buffer.writeUInt16LE(1, 22);
  buffer.writeUInt32LE(sampleRate, 24);
  buffer.writeUInt32LE(sampleRate * 2, 28);
  buffer.writeUInt16LE(2, 32);
  buffer.writeUInt16LE(16, 34);
  buffer.write('data', 36, 'ascii');
  buffer.writeUInt32LE(dataBytes, 40);

  for (const [wordIndex, word] of fixture.words.entries()) {
    const startSample = Math.max(0, Math.floor((word.startUs * sampleRate) / 1_000_000));
    const endSample = Math.min(totalSamples, Math.ceil((word.endUs * sampleRate) / 1_000_000));
    const freqHz = 220 + (wordIndex % 5) * 45;
    for (let sample = startSample; sample < endSample; sample += 1) {
      const value = Math.round(9000 * Math.sin((2 * Math.PI * freqHz * sample) / sampleRate));
      buffer.writeInt16LE(value, 44 + sample * 2);
    }
  }
  return buffer;
}

export interface ConfiguredSpeechSttOptions {
  readonly audioWavBytes: Buffer;
  readonly language: SpeechLanguage;
  readonly endpointUrl: string;
  readonly modelId: string;
  readonly apiKey?: string | undefined;
  readonly consent: boolean;
  readonly timeoutMs?: number | undefined;
  readonly fetchImpl?: typeof fetch | undefined;
  readonly signal?: AbortSignal | undefined;
}

export interface ConfiguredSpeechTranscript {
  readonly language: SpeechLanguage;
  readonly words: readonly SpeechWord[];
  readonly speakers: readonly { readonly id: string; readonly name: string }[];
  readonly provenance: {
    readonly providerId: string;
    readonly modelId: string;
    readonly createdAt: string;
    readonly endpointOrigin?: string;
  };
}

export interface ConfiguredSpeechSttResult {
  readonly transcript: ConfiguredSpeechTranscript;
  readonly rawTranscriptBytes: Buffer;
  readonly rawTranscriptSha256: string;
  readonly endpointOrigin: string;
}

/** Transcribe audio via an explicitly consented user-configured OpenAI-compatible endpoint. */
export async function transcribeWithConfiguredApi(
  options: ConfiguredSpeechSttOptions,
): Promise<ConfiguredSpeechSttResult> {
  if (options.signal?.aborted === true) {
    throw new SpeechWorkerError('CANCELED', 'Speech transcription canceled');
  }
  if (!options.consent) {
    throw new SpeechWorkerError(
      'CONSENT_DENIED',
      'Explicit --consent is required before sending audio to a configured speech endpoint',
    );
  }
  const targetUrl = validateConfiguredSpeechEndpoint(options.endpointUrl, '/audio/transcriptions');

  let wavInfo: ReturnType<typeof inspectWavPcmFraming>;
  try {
    wavInfo = inspectWavPcmFraming(options.audioWavBytes);
  } catch (error) {
    throw new SpeechWorkerError(
      'INCOMPATIBLE_REQUEST',
      error instanceof Error ? error.message : 'Configured STT requires a valid PCM16 WAV input',
    );
  }

  const modelId = options.modelId.trim() || 'whisper-1';
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  if (typeof fetchImpl !== 'function') {
    throw new SpeechWorkerError('SETUP_REQUIRED', 'HTTP fetch runtime is unavailable');
  }

  const form = new FormData();
  const audioCopy = Uint8Array.from(options.audioWavBytes);
  form.append('file', new Blob([audioCopy], { type: 'audio/wav' }), 'audio.wav');
  form.append('model', modelId);
  form.append('language', options.language === 'fa-IR' ? 'fa' : 'en');
  form.append('response_format', 'verbose_json');
  form.append('timestamp_granularities[]', 'word');

  const controller = new AbortController();
  const timeoutMs = options.timeoutMs ?? CONFIGURED_STT_TIMEOUT_MS;
  const timer = setTimeout(() => controller.abort(new Error('timeout')), timeoutMs);
  const onParentAbort = () => controller.abort(options.signal?.reason);
  options.signal?.addEventListener('abort', onParentAbort, { once: true });

  let response: Response;
  try {
    const headers: Record<string, string> = {
      accept: 'application/json',
    };
    if (options.apiKey !== undefined && options.apiKey.trim().length > 0) {
      headers.authorization = `Bearer ${options.apiKey.trim()}`;
    }
    response = await fetchImpl(targetUrl.toString(), {
      method: 'POST',
      redirect: 'error',
      signal: controller.signal,
      headers,
      body: form,
    });
  } catch (error) {
    clearTimeout(timer);
    options.signal?.removeEventListener('abort', onParentAbort);
    if (options.signal?.aborted) {
      throw new SpeechWorkerError('CANCELED', 'Speech transcription canceled');
    }
    throw new SpeechWorkerError(
      'NETWORK_ERROR',
      `Configured speech transcription request failed: ${scrubSpeechSecrets(
        error instanceof Error ? error.message : String(error),
        options.apiKey,
      )}`,
    );
  }
  clearTimeout(timer);
  options.signal?.removeEventListener('abort', onParentAbort);

  if (options.signal?.aborted) {
    throw new SpeechWorkerError('CANCELED', 'Speech transcription canceled');
  }
  if (!response.ok) {
    const rawDetail = (await response.text().catch(() => '')).slice(0, 256);
    const detail = scrubSpeechSecrets(rawDetail, options.apiKey);
    throw new SpeechWorkerError(
      response.status === 400 || response.status === 422 ? 'INCOMPATIBLE_REQUEST' : 'NETWORK_ERROR',
      `Configured speech transcription API returned HTTP ${response.status}${detail ? `: ${detail}` : ''}`,
    );
  }

  const rawText = await readBoundedTextResponse(response, CONFIGURED_STT_MAX_BYTES);
  let payload: unknown;
  try {
    payload = JSON.parse(rawText);
  } catch {
    throw new SpeechWorkerError(
      'INVALID_OUTPUT',
      'Configured speech transcription did not return valid JSON',
    );
  }

  const normalized = normalizeConfiguredSttResponse(
    payload,
    options.language,
    modelId,
    targetUrl.origin,
    wavInfo.durationUs,
  );
  const rawTranscriptBytes = Buffer.from(JSON.stringify(normalized), 'utf8');
  if (rawTranscriptBytes.byteLength > CONFIGURED_STT_MAX_BYTES) {
    throw new SpeechWorkerError('INVALID_OUTPUT', 'Transcript payload exceeds safe byte limit');
  }
  const rawTranscriptSha256 = createHash('sha256').update(rawTranscriptBytes).digest('hex');

  return {
    transcript: normalized,
    rawTranscriptBytes,
    rawTranscriptSha256,
    endpointOrigin: targetUrl.origin,
  };
}

function normalizeConfiguredSttResponse(
  payload: unknown,
  language: SpeechLanguage,
  requestedModelId: string,
  endpointOrigin: string,
  maxDurationUs: number,
): ConfiguredSpeechTranscript {
  const direct = parseSpeechTranscript(payload);
  if (direct !== undefined) {
    if (direct.language !== language) {
      throw new SpeechWorkerError(
        'INVALID_OUTPUT',
        `Transcript language '${direct.language}' does not match requested '${language}'`,
      );
    }
    return {
      ...direct,
      provenance: {
        providerId: 'openai-compatible-speech',
        modelId: requestedModelId,
        createdAt: direct.provenance.createdAt,
        endpointOrigin,
      },
    };
  }

  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
    throw new SpeechWorkerError('INVALID_OUTPUT', 'Transcript payload must be a JSON object');
  }
  const record = payload as Record<string, unknown>;
  const rawWords = Array.isArray(record['words']) ? record['words'] : undefined;
  if (rawWords === undefined) {
    throw new SpeechWorkerError(
      'INVALID_OUTPUT',
      'Configured STT response must provide word-level timestamps in words[]',
    );
  }

  const words: SpeechWord[] = [];
  let previousEndUs = 0;
  for (const item of rawWords) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) {
      throw new SpeechWorkerError('INVALID_OUTPUT', 'Configured STT word entry is malformed');
    }
    const wordObj = item as Record<string, unknown>;
    const rawToken =
      typeof wordObj['text'] === 'string'
        ? wordObj['text']
        : typeof wordObj['word'] === 'string'
          ? wordObj['word']
          : undefined;
    if (rawToken === undefined || rawToken.trim().length === 0) {
      throw new SpeechWorkerError('INVALID_OUTPUT', 'Configured STT returned an empty word token');
    }
    let startUs: number;
    let endUs: number;
    if (typeof wordObj['startUs'] === 'number' && typeof wordObj['endUs'] === 'number') {
      startUs = Math.round(wordObj['startUs']);
      endUs = Math.round(wordObj['endUs']);
    } else if (typeof wordObj['start'] === 'number' && typeof wordObj['end'] === 'number') {
      startUs = Math.round(wordObj['start'] * 1_000_000);
      endUs = Math.round(wordObj['end'] * 1_000_000);
    } else {
      throw new SpeechWorkerError(
        'INVALID_OUTPUT',
        'Configured STT word lacks valid timing bounds',
      );
    }
    if (startUs < previousEndUs && previousEndUs - startUs <= 100_000 && endUs > previousEndUs) {
      startUs = previousEndUs;
    }
    if (
      !Number.isSafeInteger(startUs) ||
      !Number.isSafeInteger(endUs) ||
      startUs < 0 ||
      endUs <= startUs ||
      startUs < previousEndUs ||
      startUs > maxDurationUs + 500_000
    ) {
      throw new SpeechWorkerError(
        'INVALID_OUTPUT',
        'Configured STT returned out-of-range word timing',
      );
    }
    const confidence =
      typeof wordObj['confidence'] === 'number' &&
      Number.isFinite(wordObj['confidence']) &&
      wordObj['confidence'] >= 0 &&
      wordObj['confidence'] <= 1
        ? wordObj['confidence']
        : undefined;
    words.push({
      text: rawToken.trim(),
      startUs,
      endUs,
      ...(confidence === undefined ? {} : { confidence }),
    });
    previousEndUs = endUs;
  }

  return {
    language,
    words,
    speakers: [],
    provenance: {
      providerId: 'openai-compatible-speech',
      modelId: requestedModelId,
      createdAt: new Date().toISOString(),
      endpointOrigin,
    },
  };
}

/** Build a SOUND-01 bilingual CaptionDocumentV1 (LTR EN / RTL FA with ZWNJ) from timed words. */
export function buildSpeechCaptionDocument(options: {
  readonly documentId: string;
  readonly language: SpeechLanguage;
  readonly transcript: SpeechTranscript | ConfiguredSpeechTranscript;
  readonly providerId: string;
  readonly modelId: string;
  readonly createdAt?: string;
}): CaptionDocumentV1 {
  const wordsMap: Record<string, CaptionWordV1> = {};
  const ordered: Array<{ readonly id: string; readonly word: CaptionWordV1 }> = [];
  const sortedWords = [...options.transcript.words].sort(
    (left, right) => left.startUs - right.startUs || left.endUs - right.endUs,
  );
  for (const [index, word] of sortedWords.entries()) {
    const id = `word-${index}`;
    const captionWord: CaptionWordV1 = {
      id,
      text: word.text,
      startUs: word.startUs,
      endUs: word.endUs,
      ...(word.confidence === undefined ? {} : { confidence: word.confidence }),
    };
    wordsMap[id] = captionWord;
    ordered.push({ id, word: captionWord });
  }

  const speakers = (options.transcript.speakers as ReadonlyArray<{ id: string; name: string }>).map(
    (speaker) => ({
      id: speaker.id,
      name: speaker.name,
    }),
  );

  const baseDocument: CaptionDocumentV1 = {
    id: options.documentId,
    language: options.language,
    direction: options.language === 'fa-IR' ? 'rtl' : 'ltr',
    speakers,
    words: wordsMap,
    segments: [],
    provenance: {
      providerId: options.providerId,
      modelId: options.modelId,
      createdAt: options.createdAt ?? new Date().toISOString(),
    },
  };

  if (ordered.length === 0) return baseDocument;

  const units = groupDisplayUnits(ordered, options.language);
  const segments: CaptionSegmentV1[] = [];
  let current: DisplayUnit[] = [];

  const flush = (): void => {
    if (current.length === 0) return;
    const cueWords = current.flatMap((unit) => unit.words);
    const first = cueWords[0]!;
    const last = cueWords[cueWords.length - 1]!;
    const joined = joinDisplayUnits(current);
    const layout = wrapCaptionLines(joined).join('\n');
    const draftSegment: CaptionSegmentV1 = {
      id: `speech-cue-${segments.length + 1}`,
      startUs: first.word.startUs,
      endUs: last.word.endUs,
      wordIds: cueWords.map((entry) => entry.id),
    };
    const plain = segmentSourceText(baseDocument, draftSegment);
    segments.push({
      ...draftSegment,
      ...(layout === plain ? {} : { textOverride: layout }),
      ...(first.word.speakerId === undefined ? {} : { speakerId: first.word.speakerId }),
    });
    current = [];
  };

  for (const unit of units) {
    const previous = current[current.length - 1];
    if (previous !== undefined) {
      const firstWord = current[0]!.words[0]!.word;
      const prevWord = previous.words[previous.words.length - 1]!.word;
      const nextWord = unit.words[0]!.word;
      const pause = nextWord.startUs - prevWord.endUs;
      const duration = unit.words[unit.words.length - 1]!.word.endUs - firstWord.startUs;
      const exceedsLines = wrapCaptionLines(joinDisplayUnits([...current, unit])).length > 2;
      if (
        pause >= PAUSE_BREAK_US ||
        /[.!?؟۔]+["'”’»)}\]]*$/u.test(previous.text.trimEnd()) ||
        duration > SOFT_DURATION_US ||
        prevWord.speakerId !== nextWord.speakerId ||
        exceedsLines
      ) {
        flush();
      }
    }
    current.push(unit);
  }
  flush();

  return {
    ...baseDocument,
    segments,
  };
}

/** Read an ordinary non-symlink file via O_NOFOLLOW within a strict byte limit. */
export function readBoundedRegularFile(
  filePath: string,
  maxBytes: number,
  label = 'Input file',
): Buffer {
  const resolved = resolve(filePath);
  let before: BigIntStats;
  try {
    before = lstatSync(resolved, { bigint: true });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      throw new SpeechWorkerError('SOURCE_UNAVAILABLE', `${label} was not found`);
    }
    throw new SpeechWorkerError('INCOMPATIBLE_REQUEST', `${label} could not be inspected`);
  }
  if (before.isSymbolicLink() || !before.isFile()) {
    throw new SpeechWorkerError(
      'INCOMPATIBLE_REQUEST',
      `${label} must be an ordinary regular file (symlinks are not permitted)`,
    );
  }
  if (before.size > BigInt(maxBytes)) {
    throw new SpeechWorkerError(
      'INCOMPATIBLE_REQUEST',
      `${label} exceeds maximum allowed ${maxBytes} bytes`,
    );
  }
  const expectedBytes = Number(before.size);
  let fd: number | undefined;
  try {
    const noFollow = constants.O_NOFOLLOW ?? 0;
    fd = openSync(resolved, constants.O_RDONLY | noFollow);
    const opened = fstatSync(fd, { bigint: true });
    if (!sameBigIntIdentity(before, opened)) {
      throw new SpeechWorkerError('SOURCE_UNAVAILABLE', `${label} changed before opening`);
    }
    const buffer = Buffer.allocUnsafe(expectedBytes);
    let offset = 0;
    while (offset < expectedBytes) {
      const read = readSync(fd, buffer, offset, expectedBytes - offset, offset);
      if (read === 0) {
        throw new SpeechWorkerError('SOURCE_UNAVAILABLE', `${label} changed during read`);
      }
      offset += read;
    }
    const afterFd = fstatSync(fd, { bigint: true });
    const afterPath = lstatSync(resolved, { bigint: true });
    if (!sameBigIntIdentity(before, afterFd) || !sameBigIntIdentity(before, afterPath)) {
      throw new SpeechWorkerError('SOURCE_UNAVAILABLE', `${label} changed during read`);
    }
    return buffer;
  } catch (error) {
    if (error instanceof SpeechWorkerError) throw error;
    throw new SpeechWorkerError('SOURCE_UNAVAILABLE', `${label} could not be read safely`);
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        /* ignore close failure */
      }
    }
  }
}

export function hasStoredOperationReceipt(
  databasePath: string,
  projectId: string,
  requestKey: string,
): boolean {
  if (statSync(databasePath, { throwIfNoEntry: false }) === undefined) return false;
  const db = new DatabaseSync(databasePath, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    const exists =
      db
        .prepare(
          "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'project_head_receipts'",
        )
        .get() !== undefined;
    if (!exists) return false;
    const keyDigest = createHash('sha256').update(requestKey, 'utf8').digest('hex');
    return (
      db
        .prepare(
          'SELECT 1 FROM project_head_receipts WHERE project_id = ? AND request_key_digest = ?',
        )
        .get(projectId, keyDigest) !== undefined
    );
  } finally {
    db.close();
  }
}

/** Commit a SOUND-01 CaptionDocumentV1 onto the project's root caption lane atomically. */
export function commitSpeechCaptionTrack(options: {
  readonly databasePath: string;
  readonly projectId: string;
  readonly document: CaptionDocumentV1;
  readonly expectedRevision?: string | undefined;
  readonly clipId?: string | undefined;
  readonly trackId?: string | undefined;
  readonly requestKey?: string | undefined;
}): {
  readonly projectId: string;
  readonly baseRevision: string | null;
  readonly resultingRevision: string;
  readonly documentId: string;
  readonly visualTrackId: string;
  readonly timelineTrackId: string;
  readonly clipId: string;
  readonly controllerId: string;
  readonly direction: 'ltr' | 'rtl' | 'auto';
  readonly language: string;
  readonly cueCount: number;
  readonly startUs: number;
  readonly durationUs: number;
  readonly replayed?: boolean;
} {
  if (options.document.segments.length === 0) {
    throw new SpeechWorkerError(
      'INCOMPATIBLE_REQUEST',
      'Cannot create a caption track from an empty transcript',
    );
  }
  const head = readSavedProjectHead(options.databasePath, options.projectId);
  if (head === undefined) {
    throw new SpeechWorkerError(
      'SOURCE_UNAVAILABLE',
      `Project '${options.projectId}' was not found`,
    );
  }

  const visual = head.bundle.visual;
  const root = visual.compositions[visual.rootCompositionId];
  if (root === undefined) {
    throw new SpeechWorkerError('SOURCE_UNAVAILABLE', 'Project root composition is missing');
  }

  const maxEndUs = Math.max(...options.document.segments.map((seg) => seg.endUs));
  const clipStartUs = 0;
  const durationUs = Math.max(1, maxEndUs);
  const captionsDigest = createHash('sha256')
    .update(
      JSON.stringify({
        language: options.document.language,
        direction: options.document.direction,
        words: options.document.words,
        segments: options.document.segments,
        speakers: options.document.speakers,
      }),
    )
    .digest('hex');

  const requestKey = options.requestKey ?? `speech-captions-${randomUUID()}`;
  const suffix =
    options.requestKey !== undefined
      ? createHash('sha256')
          .update(`${options.requestKey}:${options.projectId}:${captionsDigest}`)
          .digest('hex')
          .slice(0, 12)
      : randomUUID().slice(0, 8);
  const clipId = options.clipId?.trim() || `speech-caption-clip-${suffix}`;
  const controllerId = `speech-caption-ctrl-${suffix}`;
  const classicTrackId = `Captions-${suffix}`;

  // Operation digest depends solely on deterministic request inputs for exact idempotent replay.
  const operationDigest = createHash('sha256')
    .update(
      JSON.stringify({
        projectId: options.projectId,
        documentId: options.document.id,
        clipId,
        requestedTrackId: options.trackId ?? null,
        language: options.document.language,
        direction: options.document.direction,
        cueCount: options.document.segments.length,
        durationUs,
        captionsDigest,
      }),
    )
    .digest('hex');

  if (options.requestKey !== undefined) {
    const replay = readStoredOperationReceipt(options.databasePath, {
      projectId: options.projectId,
      requestKey,
      expectedRevision: options.expectedRevision,
      policyDigest: CAPTION_POLICY_DIGEST,
      operationDigest,
    });
    if (replay !== undefined) {
      const existingVisualTrack = root.tracks.find((candidate) =>
        candidate.clips.some((clip) => clip.id === clipId),
      );
      return {
        projectId: options.projectId,
        baseRevision: replay.baseRevision,
        resultingRevision: replay.resultingRevision,
        documentId: options.document.id,
        visualTrackId: existingVisualTrack?.id ?? options.trackId ?? 'caption-track-1',
        timelineTrackId: classicTrackId,
        clipId,
        controllerId,
        direction: options.document.direction,
        language: options.document.language,
        cueCount: options.document.segments.length,
        startUs: clipStartUs,
        durationUs,
        replayed: true,
      };
    }
  }

  if (options.expectedRevision !== undefined && head.revision !== options.expectedRevision) {
    throw new StaleProjectHeadError(head.revision);
  }
  if (visual.captionDocuments[options.document.id] !== undefined) {
    throw new SpeechWorkerError(
      'INCOMPATIBLE_REQUEST',
      `Caption document '${options.document.id}' already exists`,
    );
  }

  let visualTrack =
    options.trackId !== undefined
      ? root.tracks.find((candidate) => candidate.id === options.trackId)
      : root.tracks.find(
          (candidate) =>
            candidate.kind === 'caption' &&
            !candidate.locked &&
            !candidate.clips.some(
              (clip) => clipStartUs < clip.startUs + clip.durationUs && clip.startUs < durationUs,
            ),
        );
  let nextVisualTracks = root.tracks;
  if (visualTrack === undefined) {
    const usedIds = new Set(root.tracks.map((track) => track.id));
    let trackIndex = root.tracks.filter((track) => track.kind === 'caption').length + 1;
    let candidateId = options.trackId?.trim() || `caption-track-${trackIndex}`;
    while (usedIds.has(candidateId)) {
      trackIndex += 1;
      candidateId = `caption-track-${trackIndex}`;
    }
    const maxOrder = Math.max(-1, ...root.tracks.map((track) => track.order));
    visualTrack = {
      id: candidateId,
      kind: 'caption',
      family: 'visual',
      name: `Captions ${trackIndex}`,
      order: maxOrder + 1,
      enabled: true,
      locked: false,
      clips: [],
    };
    nextVisualTracks = [...root.tracks, visualTrack];
  } else {
    if (visualTrack.kind !== 'caption') {
      throw new SpeechWorkerError(
        'INCOMPATIBLE_REQUEST',
        `Track '${visualTrack.id}' is not a caption track`,
      );
    }
    if (visualTrack.locked) {
      throw new SpeechWorkerError(
        'INCOMPATIBLE_REQUEST',
        `Caption track '${visualTrack.id}' is locked`,
      );
    }
    if (
      visualTrack.clips.some(
        (clip) => clipStartUs < clip.startUs + clip.durationUs && clip.startUs < durationUs,
      )
    ) {
      throw new SpeechWorkerError(
        'INCOMPATIBLE_REQUEST',
        `Caption track '${visualTrack.id}' already has an overlapping caption clip`,
      );
    }
  }

  const targetVisualTrackId = visualTrack.id;
  const visualWithCaption = {
    ...visual,
    captionDocuments: {
      ...visual.captionDocuments,
      [options.document.id]: options.document,
    },
    compositions: {
      ...visual.compositions,
      [root.id]: {
        ...root,
        tracks: nextVisualTracks.map((candidate) =>
          candidate.id !== targetVisualTrackId
            ? candidate
            : {
                ...candidate,
                clips: [
                  ...candidate.clips,
                  {
                    kind: 'caption' as const,
                    id: clipId,
                    startUs: clipStartUs,
                    durationUs,
                    captionDocumentId: options.document.id,
                  },
                ],
              },
        ),
      },
    },
  };

  const placement = addClassicCaptionTimelinePlacement({
    timeline: head.bundle.timeline,
    project: visualWithCaption,
    clipId,
    documentId: options.document.id,
    controllerId,
    trackId: classicTrackId,
    startUs: clipStartUs,
    durationUs,
  });

  const nextBundle = {
    ...head.bundle,
    timeline: placement.timeline,
    visual: {
      ...placement.project,
      ...(placement.project.pluginData['joy.captions.burnIn'] === undefined
        ? {
            pluginData: {
              ...placement.project.pluginData,
              'joy.captions.burnIn': true,
            },
          }
        : {}),
    },
  };

  const store = new SqliteProjectHeadStore(options.databasePath);
  try {
    const receipt = store.commitWithUndo({
      projectId: options.projectId,
      requestKey,
      expectedRevision: head.revision,
      bundle: nextBundle,
      policyDigest: CAPTION_POLICY_DIGEST,
      operationDigest,
    });
    return {
      projectId: options.projectId,
      baseRevision: receipt.baseRevision,
      resultingRevision: receipt.resultingRevision,
      documentId: options.document.id,
      visualTrackId: targetVisualTrackId,
      timelineTrackId: classicTrackId,
      clipId,
      controllerId,
      direction: options.document.direction,
      language: options.document.language,
      cueCount: options.document.segments.length,
      startUs: clipStartUs,
      durationUs,
      replayed: false,
    };
  } finally {
    store.close();
  }
}

export interface SpeechEvaluationMetrics {
  readonly referenceWordCount: number;
  readonly hypothesisWordCount: number;
  readonly alignedWordCount: number;
  readonly hits: number;
  readonly substitutions: number;
  readonly insertions: number;
  readonly deletions: number;
  readonly wer: number;
  readonly werIgnoringZwnj: number;
  readonly zwnjExpectedTokens: number;
  readonly zwnjPreservedTokens: number;
  readonly zwnjPreservationRate: number;
  readonly meanStartEdgeErrorMs: number;
  readonly maxStartEdgeErrorMs: number;
  readonly meanEndEdgeErrorMs: number;
  readonly maxEndEdgeErrorMs: number;
  readonly meanEdgeErrorMs: number;
  readonly maxEdgeErrorMs: number;
}

export interface SpeechEvaluationReport {
  readonly schemaVersion: 1;
  readonly kind: 'speech-evaluation-report';
  readonly status: 'evaluated' | 'runtime-unavailable';
  readonly language: SpeechLanguage;
  readonly fixtureId: string;
  readonly route: 'local-process' | 'configured-api' | 'external-hypothesis' | 'unavailable';
  readonly modelIdentity: {
    readonly modelId: string;
    readonly modelManifestSha256?: string | undefined;
    readonly endpointOrigin?: string | undefined;
  };
  readonly thresholds: SpeechEvaluationThresholds;
  readonly metrics?: SpeechEvaluationMetrics | undefined;
  readonly checks?:
    | {
        readonly werPassed: boolean;
        readonly meanEdgePassed: boolean;
        readonly peakEdgePassed: boolean;
        readonly zwnjPassed: boolean;
      }
    | undefined;
  readonly passed: boolean;
  readonly telemetry: {
    readonly wallTimeMs: number;
    readonly cpuUserMs: number;
    readonly cpuSystemMs: number;
    readonly peakRssBytes: number;
  };
  readonly unavailableRuntime?: UnavailableRuntimeDiagnostic | undefined;
}

export interface UnavailableRuntimeDiagnostic {
  readonly code: 'SETUP_REQUIRED';
  readonly fallbackBehavior: 'none-zero-silent-cloud-fallback';
  readonly language: SpeechLanguage;
  readonly requestedModelId: string;
  readonly sttReady: boolean;
  readonly ttsReadyForLanguage: boolean;
  readonly sttStatus: SpeechStatusModelV1 | undefined;
  readonly ttsStatus: SpeechStatusModelV1 | undefined;
  readonly fullStatus: SpeechStatusV1;
  readonly missingRequirements: readonly string[];
  readonly remediation: readonly string[];
}

export async function buildUnavailableRuntimeDiagnostic(options: {
  readonly language: SpeechLanguage;
  readonly requestedModelId: string;
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly availability?: SpeechAvailability | undefined;
}): Promise<UnavailableRuntimeDiagnostic> {
  const status = await speechStatusFromEnvironment(options.env ?? process.env);
  const sttStatus = status.models.find((model) => model.operation === 'transcribe');
  const targetTtsId = options.language === 'fa-IR' ? 'chatterbox-fa' : 'kokoro-82m';
  const ttsStatus = status.models.find((model) => model.modelId === targetTtsId);
  const sttReady =
    options.availability !== undefined
      ? options.availability.transcribe !== undefined
      : sttStatus?.state === 'preflight-ready';
  const ttsReadyForLanguage =
    options.availability !== undefined
      ? options.availability.synthesis[targetTtsId] !== undefined
      : ttsStatus?.state === 'preflight-ready';
  const missingRequirements: string[] = [];
  if (!sttReady) {
    missingRequirements.push(
      `STT (${sttStatus?.modelId ?? 'faster-whisper-large-v3-turbo'}): state=${options.availability !== undefined ? 'unavailable' : (sttStatus?.state ?? 'unavailable')}, probe=${options.availability !== undefined ? 'not-confirmed' : (sttStatus?.dependencyProbe ?? 'not-confirmed')}${sttStatus?.reasonCode && options.availability === undefined ? ` (${sttStatus.reasonCode})` : ''}`,
    );
  }
  if (!ttsReadyForLanguage) {
    const injectedReason =
      targetTtsId === 'chatterbox-fa'
        ? options.availability?.setupRequired?.['chatterbox-fa']
        : undefined;
    const reason = options.availability !== undefined ? injectedReason : ttsStatus?.reasonCode;
    missingRequirements.push(
      `TTS (${ttsStatus?.modelId ?? targetTtsId}): state=${options.availability !== undefined ? (injectedReason ? 'setup-required' : 'unavailable') : (ttsStatus?.state ?? 'unavailable')}, probe=${options.availability !== undefined ? 'not-confirmed' : (ttsStatus?.dependencyProbe ?? 'not-confirmed')}${reason ? ` (${reason})` : ''}`,
    );
  }
  return {
    code: 'SETUP_REQUIRED',
    fallbackBehavior: 'none-zero-silent-cloud-fallback',
    language: options.language,
    requestedModelId: options.requestedModelId,
    sttReady,
    ttsReadyForLanguage,
    sttStatus,
    ttsStatus,
    fullStatus: status,
    missingRequirements,
    remediation: [
      'Run `joy speech status --json` to inspect missing Python runtime or local model weight paths.',
      'Or configure an explicit OpenAI-compatible user endpoint with `--base-url <url> --consent`.',
    ],
  };
}

/** Deterministic Levenshtein WER + word-edge boundary ms evaluation against human-timed truth. */
export function evaluateTranscriptionAgainstReference(options: {
  readonly fixture: SpeechEvaluationFixture;
  readonly hypothesisWords: readonly TimedReferenceWord[];
  readonly route: 'local-process' | 'configured-api' | 'external-hypothesis';
  readonly modelId: string;
  readonly modelManifestSha256?: string | undefined;
  readonly endpointOrigin?: string | undefined;
  readonly wallTimeMs: number;
  readonly cpuUserMs: number;
  readonly cpuSystemMs: number;
}): SpeechEvaluationReport {
  const refTokens = options.fixture.words.map((word) => ({
    word,
    norm: normalizeEvalToken(word.text, options.fixture.language, true),
    normNoZwnj: normalizeEvalToken(word.text, options.fixture.language, false),
  }));
  const hypTokens = options.hypothesisWords.map((word) => ({
    word,
    norm: normalizeEvalToken(word.text, options.fixture.language, true),
    normNoZwnj: normalizeEvalToken(word.text, options.fixture.language, false),
  }));

  const alignmentStrict = alignWordTokens(
    refTokens.map((t) => t.norm),
    hypTokens.map((t) => t.norm),
  );
  const alignmentNoZwnj = alignWordTokens(
    refTokens.map((t) => t.normNoZwnj),
    hypTokens.map((t) => t.normNoZwnj),
  );

  const n = refTokens.length;
  const wer =
    n === 0
      ? hypTokens.length === 0
        ? 0
        : 1
      : roundMetric(
          (alignmentStrict.substitutions + alignmentStrict.deletions + alignmentStrict.insertions) /
            n,
        );
  const werIgnoringZwnj =
    n === 0
      ? hypTokens.length === 0
        ? 0
        : 1
      : roundMetric(
          (alignmentNoZwnj.substitutions + alignmentNoZwnj.deletions + alignmentNoZwnj.insertions) /
            n,
        );

  const startErrorsMs: number[] = [];
  const endErrorsMs: number[] = [];
  let zwnjExpectedTokens = 0;
  let zwnjPreservedTokens = 0;
  for (const [refIdx, refItem] of refTokens.entries()) {
    if (refItem.norm.includes(ZWNJ)) {
      zwnjExpectedTokens += 1;
      const pairedHypIdx = alignmentStrict.matchedPairs.find(
        (pair) => pair.refIndex === refIdx,
      )?.hypIndex;
      if (pairedHypIdx !== undefined && hypTokens[pairedHypIdx]!.norm.includes(ZWNJ)) {
        zwnjPreservedTokens += 1;
      }
    }
  }
  const zwnjPreservationRate =
    zwnjExpectedTokens === 0 ? 1 : roundMetric(zwnjPreservedTokens / zwnjExpectedTokens);

  for (const pair of alignmentStrict.matchedPairs) {
    const refWord = refTokens[pair.refIndex]!.word;
    const hypWord = hypTokens[pair.hypIndex]!.word;
    startErrorsMs.push(Math.abs(hypWord.startUs - refWord.startUs) / 1000);
    endErrorsMs.push(Math.abs(hypWord.endUs - refWord.endUs) / 1000);
  }

  const allEdgeErrorsMs = [...startErrorsMs, ...endErrorsMs];
  const meanStartEdgeErrorMs =
    startErrorsMs.length === 0 ? 0 : roundMetric(sum(startErrorsMs) / startErrorsMs.length);
  const maxStartEdgeErrorMs =
    startErrorsMs.length === 0 ? 0 : roundMetric(Math.max(...startErrorsMs));
  const meanEndEdgeErrorMs =
    endErrorsMs.length === 0 ? 0 : roundMetric(sum(endErrorsMs) / endErrorsMs.length);
  const maxEndEdgeErrorMs = endErrorsMs.length === 0 ? 0 : roundMetric(Math.max(...endErrorsMs));
  const meanEdgeErrorMs =
    allEdgeErrorsMs.length === 0 ? 0 : roundMetric(sum(allEdgeErrorsMs) / allEdgeErrorsMs.length);
  const maxEdgeErrorMs =
    allEdgeErrorsMs.length === 0 ? 0 : roundMetric(Math.max(...allEdgeErrorsMs));

  const thresholds = getSpeechEvaluationThresholds(options.fixture.language);
  const werPassed = wer <= thresholds.maxWer;
  const meanEdgePassed =
    alignedEdgeValid(alignmentStrict.matchedPairs.length, n) &&
    meanEdgeErrorMs <= thresholds.maxMeanEdgeErrorMs;
  const peakEdgePassed =
    alignedEdgeValid(alignmentStrict.matchedPairs.length, n) &&
    maxEdgeErrorMs <= thresholds.maxPeakEdgeErrorMs;
  const zwnjPassed = zwnjPreservationRate >= thresholds.minZwnjPreservationRate;
  const passed = werPassed && meanEdgePassed && peakEdgePassed && zwnjPassed;

  return {
    schemaVersion: 1,
    kind: 'speech-evaluation-report',
    status: 'evaluated',
    language: options.fixture.language,
    fixtureId: options.fixture.fixtureId,
    route: options.route,
    modelIdentity: {
      modelId: options.modelId,
      ...(options.modelManifestSha256 === undefined
        ? {}
        : { modelManifestSha256: options.modelManifestSha256 }),
      ...(options.endpointOrigin === undefined ? {} : { endpointOrigin: options.endpointOrigin }),
    },
    thresholds,
    metrics: {
      referenceWordCount: n,
      hypothesisWordCount: hypTokens.length,
      alignedWordCount: alignmentStrict.matchedPairs.length,
      hits: alignmentStrict.hits,
      substitutions: alignmentStrict.substitutions,
      insertions: alignmentStrict.insertions,
      deletions: alignmentStrict.deletions,
      wer,
      werIgnoringZwnj,
      zwnjExpectedTokens,
      zwnjPreservedTokens,
      zwnjPreservationRate,
      meanStartEdgeErrorMs,
      maxStartEdgeErrorMs,
      meanEndEdgeErrorMs,
      maxEndEdgeErrorMs,
      meanEdgeErrorMs,
      maxEdgeErrorMs,
    },
    checks: {
      werPassed,
      meanEdgePassed,
      peakEdgePassed,
      zwnjPassed,
    },
    passed,
    telemetry: {
      wallTimeMs: roundMetric(options.wallTimeMs),
      cpuUserMs: roundMetric(options.cpuUserMs),
      cpuSystemMs: roundMetric(options.cpuSystemMs),
      peakRssBytes: process.memoryUsage().rss,
    },
  };
}

/** Digest directory filenames + byte lengths of an installed speech model for report provenance. */
export function computeModelDirectoryDigest(modelPath: string | undefined): string | undefined {
  if (modelPath === undefined || !existsSync(modelPath)) return undefined;
  try {
    const stat = statSync(modelPath);
    if (!stat.isDirectory()) return undefined;
    const hash = createHash('sha256');
    const entries = readdirSync(modelPath, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    );
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const entryStat = statSync(join(modelPath, entry.name));
      hash.update(`${entry.name}:${entryStat.size}\n`);
    }
    return hash.digest('hex');
  } catch {
    return undefined;
  }
}

export function loadEvaluationInputFile(
  inputPath: string,
  defaultLanguage: SpeechLanguage,
): {
  readonly fixture: SpeechEvaluationFixture;
  readonly hypothesisWords?: readonly TimedReferenceWord[] | undefined;
  readonly audioPath?: string | undefined;
} {
  const rawBytes = readBoundedRegularFile(
    inputPath,
    CONFIGURED_STT_MAX_BYTES,
    'Evaluation input file',
  );
  let raw: unknown;
  try {
    raw = JSON.parse(rawBytes.toString('utf8')) as unknown;
  } catch {
    throw new SpeechWorkerError(
      'INCOMPATIBLE_REQUEST',
      'Evaluation input must be valid UTF-8 JSON',
    );
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new SpeechWorkerError('INCOMPATIBLE_REQUEST', 'Evaluation input JSON must be an object');
  }
  const obj = raw as Record<string, unknown>;
  const language: SpeechLanguage =
    obj['language'] === 'fa-IR' || obj['language'] === 'en-US' ? obj['language'] : defaultLanguage;

  const refSource = Array.isArray(obj['referenceWords'])
    ? parseTimedWordList(obj['referenceWords'], 'referenceWords')
    : getSpeechEvaluationFixture(language).words;

  const fixtureId =
    typeof obj['fixtureId'] === 'string' && obj['fixtureId'].trim().length > 0
      ? obj['fixtureId'].trim()
      : Array.isArray(obj['referenceWords'])
        ? 'custom-eval-fixture'
        : getSpeechEvaluationFixture(language).fixtureId;

  const sentence =
    typeof obj['sentence'] === 'string' && obj['sentence'].trim().length > 0
      ? obj['sentence'].trim()
      : refSource.map((w) => w.text).join(' ');

  const totalDurationUs = Math.max(
    1,
    ...refSource.map((word) => word.endUs),
    getSpeechEvaluationFixture(language).totalDurationUs,
  );

  const hypothesisWords = Array.isArray(obj['hypothesisWords'])
    ? parseTimedWordList(obj['hypothesisWords'], 'hypothesisWords')
    : Array.isArray(obj['words'])
      ? parseTimedWordList(obj['words'], 'words')
      : undefined;

  const audioPath =
    typeof obj['audioPath'] === 'string' && obj['audioPath'].trim().length > 0
      ? obj['audioPath'].trim()
      : undefined;

  return {
    fixture: { fixtureId, language, sentence, words: refSource, totalDurationUs },
    hypothesisWords,
    audioPath,
  };
}

export function getSttModelAvailability(
  availability: SpeechAvailability,
): SpeechAvailability['transcribe'] {
  return availability.transcribe;
}

function parseTimedWordList(value: unknown, label: string): readonly TimedReferenceWord[] {
  if (!Array.isArray(value)) {
    throw new SpeechWorkerError('INCOMPATIBLE_REQUEST', `${label} must be an array`);
  }
  return value.map((entry, index) => {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
      throw new SpeechWorkerError('INCOMPATIBLE_REQUEST', `${label}[${index}] must be an object`);
    }
    const obj = entry as Record<string, unknown>;
    const text = typeof obj['text'] === 'string' ? obj['text'].trim() : '';
    const startUs = typeof obj['startUs'] === 'number' ? Math.round(obj['startUs']) : NaN;
    const endUs = typeof obj['endUs'] === 'number' ? Math.round(obj['endUs']) : NaN;
    if (
      text.length === 0 ||
      !Number.isSafeInteger(startUs) ||
      !Number.isSafeInteger(endUs) ||
      startUs < 0 ||
      endUs <= startUs
    ) {
      throw new SpeechWorkerError(
        'INCOMPATIBLE_REQUEST',
        `${label}[${index}] must contain text and valid integer startUs < endUs`,
      );
    }
    return { text, startUs, endUs };
  });
}

function normalizeEvalToken(
  token: string,
  language: SpeechLanguage,
  preserveZwnj: boolean,
): string {
  let normalized = token.normalize('NFC').trim();
  if (language === 'fa-IR') {
    normalized = normalized
      .replace(/\u0643/gu, '\u06A9')
      .replace(/\u064A/gu, '\u06CC')
      .replace(/[\u064B-\u065F\u0670]/gu, '');
    if (!preserveZwnj) {
      normalized = normalized.replace(/\u200C/gu, '');
    }
    normalized = normalized.replace(/^[.,!?؟،؛:"'«»()[\]{}۔]+|[.,!?؟،؛:"'«»()[\]{}۔]+$/gu, '');
    return normalized;
  }
  normalized = normalized
    .toLowerCase()
    .replace(/^[.,!?;:"'()[\]{}«»]+|[.,!?;:"'()[\]{}«»]+$/gu, '');
  return normalized;
}

function alignWordTokens(
  ref: readonly string[],
  hyp: readonly string[],
): {
  readonly hits: number;
  readonly substitutions: number;
  readonly insertions: number;
  readonly deletions: number;
  readonly matchedPairs: ReadonlyArray<{ readonly refIndex: number; readonly hypIndex: number }>;
} {
  const m = ref.length;
  const n = hyp.length;
  const cols = n + 1;
  const dp = new Int32Array((m + 1) * cols);
  // 0 = match, 1 = sub, 2 = del, 3 = ins
  const op = new Uint8Array((m + 1) * cols);

  for (let i = 1; i <= m; i += 1) {
    dp[i * cols] = i;
    op[i * cols] = 2;
  }
  for (let j = 1; j <= n; j += 1) {
    dp[j] = j;
    op[j] = 3;
  }

  for (let i = 1; i <= m; i += 1) {
    for (let j = 1; j <= n; j += 1) {
      const equal = ref[i - 1] === hyp[j - 1];
      const diagCost = (dp[(i - 1) * cols + (j - 1)] ?? 0) + (equal ? 0 : 1);
      const delCost = (dp[(i - 1) * cols + j] ?? 0) + 1;
      const insCost = (dp[i * cols + (j - 1)] ?? 0) + 1;
      const idx = i * cols + j;
      if (diagCost <= delCost && diagCost <= insCost) {
        dp[idx] = diagCost;
        op[idx] = equal ? 0 : 1;
      } else if (delCost <= insCost) {
        dp[idx] = delCost;
        op[idx] = 2;
      } else {
        dp[idx] = insCost;
        op[idx] = 3;
      }
    }
  }

  let i = m;
  let j = n;
  let hits = 0;
  let substitutions = 0;
  let insertions = 0;
  let deletions = 0;
  const matchedPairs: Array<{ readonly refIndex: number; readonly hypIndex: number }> = [];

  while (i > 0 || j > 0) {
    const step = op[i * cols + j] ?? 0;
    if (step === 0) {
      hits += 1;
      matchedPairs.push({ refIndex: i - 1, hypIndex: j - 1 });
      i -= 1;
      j -= 1;
    } else if (step === 1) {
      substitutions += 1;
      matchedPairs.push({ refIndex: i - 1, hypIndex: j - 1 });
      i -= 1;
      j -= 1;
    } else if (step === 2) {
      deletions += 1;
      i -= 1;
    } else {
      insertions += 1;
      j -= 1;
    }
  }

  matchedPairs.reverse();
  return { hits, substitutions, insertions, deletions, matchedPairs };
}

function alignedEdgeValid(alignedCount: number, refCount: number): boolean {
  if (refCount === 0) return true;
  return alignedCount > 0;
}

function sum(values: readonly number[]): number {
  let total = 0;
  for (const value of values) total += value;
  return total;
}

function roundMetric(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

interface DisplayWord {
  readonly id: string;
  readonly word: CaptionWordV1;
  readonly text: string;
}

interface DisplayUnit {
  readonly words: readonly DisplayWord[];
  readonly text: string;
}

function groupDisplayUnits(
  entries: readonly { readonly id: string; readonly word: CaptionWordV1 }[],
  language: SpeechLanguage,
): DisplayUnit[] {
  const repairedTexts = entries.map(({ word }) => word.text.normalize('NFC'));
  if (language === 'fa-IR') {
    for (let index = 0; index + 1 < repairedTexts.length; index += 1) {
      const first = repairedTexts[index]!;
      const second = repairedTexts[index + 1]!;
      if ((first === 'می' || first === 'نمی') && second === 'باشد') {
        repairedTexts[index] = `${first}${ZWNJ}`;
      }
    }
  }
  const displayWords: DisplayWord[] = entries.map(({ id, word }, index) => ({
    id,
    word,
    text: repairedTexts[index] ?? word.text,
  }));

  const units: DisplayUnit[] = [];
  for (let index = 0; index < displayWords.length; index += 1) {
    const first = displayWords[index]!;
    const second = displayWords[index + 1];
    if (second !== undefined && first.text.endsWith(ZWNJ)) {
      units.push({ words: [first, second], text: `${first.text}${second.text}` });
      index += 1;
    } else {
      units.push({ words: [first], text: first.text });
    }
  }
  return units;
}

function joinDisplayUnits(units: readonly DisplayUnit[]): string {
  let result = '';
  for (const unit of units) {
    const joinsPrevious = result.endsWith(ZWNJ);
    result += `${result.length > 0 && !joinsPrevious ? ' ' : ''}${unit.text}`;
  }
  return result;
}

function wrapCaptionLines(text: string): string[] {
  const chunks = text.trim().split(/\s+/u).filter(Boolean);
  const lines: string[] = [];
  let line = '';
  for (const chunk of chunks) {
    const candidate = line.length === 0 ? chunk : `${line} ${chunk}`;
    if (graphemesOf(candidate).length <= MAX_LINE_GRAPHEMES) {
      line = candidate;
      continue;
    }
    if (line.length > 0) lines.push(line);
    line = chunk;
  }
  if (line.length > 0) lines.push(line);
  const splitLines: string[] = [];
  for (const entry of lines) {
    const chars = graphemesOf(entry);
    for (let index = 0; index < chars.length; index += MAX_LINE_GRAPHEMES) {
      splitLines.push(chars.slice(index, index + MAX_LINE_GRAPHEMES).join(''));
    }
  }
  return splitLines;
}

function graphemesOf(text: string): string[] {
  const Segmenter = (Intl as { Segmenter?: typeof Intl.Segmenter }).Segmenter;
  if (typeof Segmenter === 'function') {
    return [...new Segmenter(undefined, { granularity: 'grapheme' }).segment(text)].map(
      ({ segment }) => segment,
    );
  }
  return Array.from(text);
}

function sameBigIntIdentity(left: BigIntStats, right: BigIntStats): boolean {
  return (
    left.isFile() &&
    right.isFile() &&
    left.dev === right.dev &&
    left.ino === right.ino &&
    left.size === right.size &&
    left.mtimeNs === right.mtimeNs &&
    left.ctimeNs === right.ctimeNs
  );
}

function readStoredOperationReceipt(
  databasePath: string,
  lookup: {
    readonly projectId: string;
    readonly requestKey: string;
    readonly expectedRevision: string | undefined;
    readonly policyDigest: string;
    readonly operationDigest: string;
  },
): ProjectHeadReceipt | undefined {
  if (statSync(databasePath, { throwIfNoEntry: false }) === undefined) return undefined;
  const db = new DatabaseSync(databasePath, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    const tableExists = (name: string) =>
      db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?").get(name) !==
      undefined;
    const keyDigest = createHash('sha256').update(lookup.requestKey, 'utf8').digest('hex');
    const policyHash = createHash('sha256').update(lookup.policyDigest, 'utf8').digest('hex');
    const opHash = createHash('sha256').update(lookup.operationDigest, 'utf8').digest('hex');

    if (tableExists('project_head_retired_requests')) {
      const retired = db
        .prepare(
          `SELECT base_revision, policy_digest_hash, operation_digest_hash
           FROM project_head_retired_requests WHERE project_id = ? AND request_key_digest = ?`,
        )
        .get(lookup.projectId, keyDigest) as
        | {
            readonly base_revision: string;
            readonly policy_digest_hash: string;
            readonly operation_digest_hash: string;
          }
        | undefined;
      if (retired !== undefined) {
        if (
          (lookup.expectedRevision !== undefined &&
            retired.base_revision !== lookup.expectedRevision) ||
          retired.policy_digest_hash !== policyHash ||
          retired.operation_digest_hash !== opHash
        ) {
          throw new ProjectHeadRequestConflictError();
        }
        throw new ProjectHeadRequestRetiredError();
      }
    }

    if (!tableExists('project_head_receipts')) return undefined;
    const row = db
      .prepare(
        `SELECT project_id, base_revision, policy_digest_hash, operation_digest_hash, resulting_revision
         FROM project_head_receipts WHERE project_id = ? AND request_key_digest = ?`,
      )
      .get(lookup.projectId, keyDigest) as
      | {
          readonly project_id: string;
          readonly base_revision: string | null;
          readonly policy_digest_hash: string;
          readonly operation_digest_hash: string;
          readonly resulting_revision: string;
        }
      | undefined;
    if (row === undefined) return undefined;
    if (
      (lookup.expectedRevision !== undefined && row.base_revision !== lookup.expectedRevision) ||
      row.policy_digest_hash !== policyHash ||
      row.operation_digest_hash !== opHash
    ) {
      throw new ProjectHeadRequestConflictError();
    }
    return {
      projectId: row.project_id,
      baseRevision: row.base_revision,
      resultingRevision: row.resulting_revision,
    };
  } finally {
    db.close();
  }
}

async function readBoundedTextResponse(response: Response, maxBytes: number): Promise<string> {
  if (response.body === null) {
    const buf = Buffer.from(await response.arrayBuffer());
    if (buf.byteLength > maxBytes) {
      throw new SpeechWorkerError('INVALID_OUTPUT', 'Configured speech response exceeds byte cap');
    }
    return buf.toString('utf8');
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value === undefined) continue;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw new SpeechWorkerError('INVALID_OUTPUT', 'Configured speech response exceeds byte cap');
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks, total).toString('utf8');
}
