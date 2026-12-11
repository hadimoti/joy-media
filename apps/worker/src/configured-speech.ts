import { createHash } from 'node:crypto';
import { SPEECH_TEXT_MAX_BYTES, SPEECH_TEXT_MAX_GRAPHEMES } from '@joy-media/job-protocol';
import { SpeechWorkerError } from './speech-errors.js';

export const SPEECH_WAV_MAX_BYTES = 32 * 1024 * 1024;
export const ZWNJ_CHAR = '\u200C';

const DEFAULT_CONFIGURED_TTS_TIMEOUT_MS = 30_000;
const OPENAI_STANDARD_TTS_MODELS = new Set(['tts-1', 'tts-1-hd', 'gpt-4o-mini-tts']);
const OPENAI_STANDARD_VOICES = new Set([
  'alloy',
  'ash',
  'ballad',
  'coral',
  'echo',
  'fable',
  'nova',
  'onyx',
  'sage',
  'shimmer',
  'verse',
]);

export interface WavPcmFramingInfo {
  readonly format: 'pcm16';
  readonly channels: number;
  readonly sampleRate: number;
  readonly byteRate: number;
  readonly blockAlign: number;
  readonly bitsPerSample: number;
  readonly dataOffset: number;
  readonly dataBytes: number;
  readonly sampleCount: number;
  readonly durationUs: number;
}

export interface SpeechCompatibilityInput {
  readonly language: 'en-US' | 'fa-IR';
  readonly modelId: string;
  readonly voiceId?: string | undefined;
  readonly purpose?: 'general' | 'personal-noncommercial' | undefined;
  readonly responseFormat?: string | undefined;
  readonly hasReferenceAudio: boolean;
}

export interface ConfiguredSpeechTransferConsent {
  readonly acknowledged: boolean;
  readonly endpointOrigin: string;
  readonly purpose?: 'general' | 'personal-noncommercial';
  readonly textSha256?: string;
  readonly revoked?: boolean;
}

export interface SpeechCloningConsentInput {
  readonly acknowledged: boolean;
  readonly speakerId?: string;
  readonly referenceSha256?: string;
  readonly scope?: 'single-synthesis' | 'project-takes';
  readonly revoked?: boolean;
}

export interface ConfiguredSpeechTtsOptions {
  readonly text: string;
  readonly language: 'en-US' | 'fa-IR';
  readonly endpointUrl: string;
  readonly apiKey?: string;
  readonly modelId: string;
  readonly voiceId: string;
  readonly purpose?: 'general' | 'personal-noncommercial';
  readonly responseFormat?: 'wav';
  readonly referenceAudioAssetId?: string;
  readonly referenceAudioPath?: string;
  readonly referenceAudioSha256?: string;
  readonly transferConsent?: ConfiguredSpeechTransferConsent;
  readonly cloningConsent?: SpeechCloningConsentInput;
  readonly isConsentRevoked?: () => boolean;
  readonly cancelled?: () => boolean;
  readonly timeoutMs?: number;
  readonly fetchImpl?: typeof fetch;
}

export interface ConfiguredSpeechTtsResult {
  readonly executionMode: 'configured-api';
  readonly endpointOrigin: string;
  readonly modelId: string;
  readonly voiceId: string;
  readonly language: 'en-US' | 'fa-IR';
  readonly textSha256: string;
  readonly zwnjCount: number;
  readonly wavBytes: Buffer;
  readonly sha256: string;
  readonly bytes: number;
  readonly durationUs: number;
  readonly wavFormat: WavPcmFramingInfo;
}

interface ParsedFmtChunk {
  readonly channels: number;
  readonly sampleRate: number;
  readonly byteRate: number;
  readonly blockAlign: number;
  readonly bitsPerSample: number;
}

/** Strict RIFF/WAVE PCM16 chunk parser enforcing container bounds and fmt/data ordering. */
export function inspectWavPcmFraming(bytes: Buffer): WavPcmFramingInfo {
  if (
    bytes.length < 44 ||
    bytes.toString('ascii', 0, 4) !== 'RIFF' ||
    bytes.toString('ascii', 8, 12) !== 'WAVE'
  ) {
    throw new Error('speech runner returned an invalid WAV');
  }
  const riffPayloadSize = bytes.readUInt32LE(4);
  const riffEnd = 8 + riffPayloadSize;
  if (riffPayloadSize < 4 || riffEnd < 12 || riffEnd > bytes.length) {
    throw new Error('speech runner returned a truncated WAV');
  }
  if (riffEnd !== bytes.length) {
    throw new Error('speech runner returned an invalid WAV with trailing unframed bytes');
  }

  let fmt: ParsedFmtChunk | undefined;
  let dataOffset: number | undefined;
  let dataBytes = 0;

  for (let offset = 12; offset < riffEnd;) {
    if (offset + 8 > riffEnd) {
      throw new Error('speech runner returned a truncated WAV');
    }
    const chunkId = bytes.toString('ascii', offset, offset + 4);
    const size = bytes.readUInt32LE(offset + 4);
    const payloadStart = offset + 8;
    const end = payloadStart + size;
    const next = end + (size % 2);
    if (next > riffEnd) {
      throw new Error('speech runner returned a truncated WAV');
    }

    if (chunkId === 'fmt ') {
      if (fmt !== undefined) {
        throw new Error('speech runner returned an invalid WAV: duplicate fmt chunk');
      }
      if (size < 16) {
        throw new Error('speech runner returned an unsupported WAV format');
      }
      const audioFormat = bytes.readUInt16LE(payloadStart);
      const channels = bytes.readUInt16LE(payloadStart + 2);
      const sampleRate = bytes.readUInt32LE(payloadStart + 4);
      const byteRate = bytes.readUInt32LE(payloadStart + 8);
      const blockAlign = bytes.readUInt16LE(payloadStart + 12);
      const bitsPerSample = bytes.readUInt16LE(payloadStart + 14);
      if (
        audioFormat !== 1 ||
        channels < 1 ||
        channels > 2 ||
        sampleRate < 8_000 ||
        sampleRate > 192_000 ||
        bitsPerSample !== 16 ||
        blockAlign !== channels * 2 ||
        byteRate !== sampleRate * blockAlign
      ) {
        throw new Error('speech runner returned an unsupported WAV format');
      }
      fmt = { channels, sampleRate, byteRate, blockAlign, bitsPerSample };
    } else if (chunkId === 'data') {
      if (fmt === undefined) {
        throw new Error('speech runner returned an invalid WAV: data chunk precedes fmt chunk');
      }
      if (dataOffset !== undefined) {
        throw new Error('speech runner returned an invalid WAV: duplicate data chunk');
      }
      dataOffset = payloadStart;
      dataBytes = size;
    }

    offset = next;
  }

  if (fmt === undefined) {
    throw new Error('speech runner returned an invalid WAV');
  }
  if (dataOffset === undefined || dataBytes < 1 || dataBytes % fmt.blockAlign !== 0) {
    throw new Error('speech runner returned a truncated WAV');
  }
  const sampleCount = dataBytes / fmt.blockAlign;
  const durationUs = Math.round((sampleCount * 1_000_000) / fmt.sampleRate);
  if (!Number.isSafeInteger(durationUs) || durationUs < 1) {
    throw new Error('speech runner returned invalid WAV duration');
  }
  return {
    format: 'pcm16',
    channels: fmt.channels,
    sampleRate: fmt.sampleRate,
    byteRate: fmt.byteRate,
    blockAlign: fmt.blockAlign,
    bitsPerSample: fmt.bitsPerSample,
    dataOffset,
    dataBytes,
    sampleCount,
    durationUs,
  };
}

export function normalizeSpeechInputText(rawText: string): {
  readonly text: string;
  readonly sha256: string;
  readonly zwnjCount: number;
} {
  if (typeof rawText !== 'string') {
    throw new SpeechWorkerError('INCOMPATIBLE_REQUEST', 'Speech text must be a string');
  }
  if (rawText.includes('\0') || hasUnpairedSurrogate(rawText)) {
    throw new SpeechWorkerError(
      'INCOMPATIBLE_REQUEST',
      'Speech text contains invalid control characters or unpaired UTF-16 surrogates',
    );
  }
  // NFC preserves Persian ZWNJ (U+200C) verbatim while normalizing canonical combining forms.
  const normalized = rawText.replace(/\r\n?/gu, '\n').normalize('NFC').trim();
  if (normalized.length === 0) {
    throw new SpeechWorkerError('INCOMPATIBLE_REQUEST', 'Speech text cannot be empty');
  }
  if (Buffer.byteLength(normalized, 'utf8') > SPEECH_TEXT_MAX_BYTES) {
    throw new SpeechWorkerError(
      'INCOMPATIBLE_REQUEST',
      `Speech text exceeds ${SPEECH_TEXT_MAX_BYTES} UTF-8 bytes`,
    );
  }
  const graphemeCount = countGraphemes(normalized);
  if (graphemeCount > SPEECH_TEXT_MAX_GRAPHEMES) {
    throw new SpeechWorkerError(
      'INCOMPATIBLE_REQUEST',
      `Speech text exceeds ${SPEECH_TEXT_MAX_GRAPHEMES} graphemes`,
    );
  }
  let zwnjCount = 0;
  for (let index = 0; index < normalized.length; index += 1) {
    if (normalized[index] === ZWNJ_CHAR) zwnjCount += 1;
  }
  const sha256 = createHash('sha256').update(normalized, 'utf8').digest('hex');
  return { text: normalized, sha256, zwnjCount };
}

export function validateSpeechRequestCompatibility(input: SpeechCompatibilityInput): void {
  if (input.responseFormat !== undefined && input.responseFormat !== 'wav') {
    throw new SpeechWorkerError(
      'INCOMPATIBLE_REQUEST',
      `Unsupported speech output format '${input.responseFormat}'; only 'wav' PCM output is supported`,
    );
  }
  const modelId = input.modelId.trim();
  if (modelId.length === 0 || /[\0\r\n]/u.test(modelId)) {
    throw new SpeechWorkerError('INCOMPATIBLE_REQUEST', 'Speech modelId is invalid');
  }
  const voiceId = input.voiceId?.trim();
  if (input.voiceId !== undefined && (!voiceId || /[\\/:?\0\r\n]/u.test(voiceId))) {
    throw new SpeechWorkerError('INCOMPATIBLE_REQUEST', 'Speech voiceId is invalid');
  }

  const lowerModel = modelId.toLowerCase();
  const lowerVoice = voiceId?.toLowerCase();
  const isKokoroVoice = lowerVoice !== undefined && /^(af|am|bf|bm)_[a-z0-9_-]+$/u.test(lowerVoice);
  const isPersianVoice = lowerVoice !== undefined && /^fa([_-][a-z0-9_-]+)?$/u.test(lowerVoice);
  const isOpenAiVoice = lowerVoice !== undefined && OPENAI_STANDARD_VOICES.has(lowerVoice);

  if (isKokoroVoice && input.language !== 'en-US') {
    throw new SpeechWorkerError(
      'INCOMPATIBLE_REQUEST',
      `English Kokoro voice '${voiceId}' is incompatible with language '${input.language}'`,
    );
  }
  if (isPersianVoice && input.language !== 'fa-IR') {
    throw new SpeechWorkerError(
      'INCOMPATIBLE_REQUEST',
      `Persian voice '${voiceId}' is incompatible with language '${input.language}'`,
    );
  }

  if (lowerModel === 'kokoro-82m') {
    if (input.language !== 'en-US') {
      throw new SpeechWorkerError(
        'INCOMPATIBLE_REQUEST',
        `Model 'kokoro-82m' supports only 'en-US', received '${input.language}'`,
      );
    }
    if (input.hasReferenceAudio) {
      throw new SpeechWorkerError(
        'INCOMPATIBLE_REQUEST',
        "Model 'kokoro-82m' does not support voice-cloning reference audio",
      );
    }
    if (lowerVoice !== undefined && (isPersianVoice || isOpenAiVoice)) {
      throw new SpeechWorkerError(
        'INCOMPATIBLE_REQUEST',
        `Voice '${voiceId}' is incompatible with model 'kokoro-82m'`,
      );
    }
    return;
  }

  if (lowerModel === 'chatterbox-fa') {
    if (input.language !== 'fa-IR') {
      throw new SpeechWorkerError(
        'INCOMPATIBLE_REQUEST',
        `Model 'chatterbox-fa' supports only 'fa-IR', received '${input.language}'`,
      );
    }
    if (input.purpose !== 'personal-noncommercial') {
      throw new SpeechWorkerError(
        'CONSENT_DENIED',
        'Chatterbox Fa is restricted to personal noncommercial use',
      );
    }
    if (lowerVoice !== undefined && (isKokoroVoice || isOpenAiVoice)) {
      throw new SpeechWorkerError(
        'INCOMPATIBLE_REQUEST',
        `Voice '${voiceId}' is incompatible with model 'chatterbox-fa'`,
      );
    }
    return;
  }

  if (lowerModel === 'chatterbox-en') {
    if (input.language !== 'en-US') {
      throw new SpeechWorkerError(
        'INCOMPATIBLE_REQUEST',
        `Model 'chatterbox-en' supports only 'en-US', received '${input.language}'`,
      );
    }
    if (lowerVoice !== undefined && (isPersianVoice || isOpenAiVoice)) {
      throw new SpeechWorkerError(
        'INCOMPATIBLE_REQUEST',
        `Voice '${voiceId}' is incompatible with model 'chatterbox-en'`,
      );
    }
    return;
  }

  if (OPENAI_STANDARD_TTS_MODELS.has(lowerModel) && input.hasReferenceAudio) {
    throw new SpeechWorkerError(
      'INCOMPATIBLE_REQUEST',
      `Model '${modelId}' does not support voice-cloning reference audio`,
    );
  }
}

export function validateConfiguredSpeechEndpoint(
  endpointUrl: string,
  endpointSuffix: '/audio/speech' | '/audio/transcriptions',
): URL {
  let parsed: URL;
  try {
    parsed = new URL(endpointUrl.trim());
  } catch {
    throw new SpeechWorkerError(
      'INCOMPATIBLE_REQUEST',
      'Configured speech endpoint URL is invalid',
    );
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw new SpeechWorkerError(
      'INCOMPATIBLE_REQUEST',
      'Configured speech endpoint URL must not embed credentials',
    );
  }
  if (parsed.search !== '' || parsed.hash !== '') {
    throw new SpeechWorkerError(
      'INCOMPATIBLE_REQUEST',
      'Configured speech endpoint URL must not contain query or hash fragments',
    );
  }
  const isLoopback =
    parsed.hostname === '127.0.0.1' ||
    parsed.hostname === 'localhost' ||
    parsed.hostname === '[::1]';
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLoopback)) {
    throw new SpeechWorkerError(
      'INCOMPATIBLE_REQUEST',
      'Configured speech endpoint URL must use HTTPS (or HTTP only on loopback hosts)',
    );
  }
  const cleanPath = parsed.pathname.replace(/\/+$/u, '');
  if (!cleanPath.endsWith(endpointSuffix)) {
    parsed.pathname = `${cleanPath}${endpointSuffix}`;
  } else {
    parsed.pathname = cleanPath;
  }
  return parsed;
}

export async function runConfiguredSpeechTts(
  options: ConfiguredSpeechTtsOptions,
): Promise<ConfiguredSpeechTtsResult> {
  if (options.cancelled?.()) {
    throw new SpeechWorkerError('CANCELED', 'Speech synthesis canceled');
  }

  const normalized = normalizeSpeechInputText(options.text);
  const hasReferenceAudio =
    options.referenceAudioAssetId !== undefined ||
    options.referenceAudioPath !== undefined ||
    options.referenceAudioSha256 !== undefined;

  validateSpeechRequestCompatibility({
    language: options.language,
    modelId: options.modelId,
    voiceId: options.voiceId,
    purpose: options.purpose ?? 'general',
    responseFormat: options.responseFormat,
    hasReferenceAudio,
  });

  const targetUrl = validateConfiguredSpeechEndpoint(options.endpointUrl, '/audio/speech');
  enforceConfiguredTransferConsent(
    options.transferConsent,
    targetUrl.origin,
    normalized.sha256,
    options.isConsentRevoked,
  );

  if (hasReferenceAudio || options.cloningConsent !== undefined) {
    if (
      !hasReferenceAudio ||
      options.referenceAudioSha256 === undefined ||
      !/^[a-f0-9]{64}$/iu.test(options.referenceAudioSha256)
    ) {
      throw new SpeechWorkerError(
        'CONSENT_DENIED',
        'Voice cloning requires a validated SHA-256 reference audio digest and explicit cloning consent',
      );
    }
    enforceCloningConsent(
      options.cloningConsent,
      options.voiceId,
      options.referenceAudioSha256.toLowerCase(),
      options.isConsentRevoked,
    );
  }

  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  if (typeof fetchImpl !== 'function') {
    throw new SpeechWorkerError('SETUP_REQUIRED', 'HTTP fetch runtime is unavailable');
  }

  const controller = new AbortController();
  const timeoutMs = options.timeoutMs ?? DEFAULT_CONFIGURED_TTS_TIMEOUT_MS;
  const timer = setTimeout(() => controller.abort(new Error('timeout')), timeoutMs);

  let response: Response;
  try {
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      accept: 'audio/wav, application/octet-stream, application/json',
    };
    if (options.apiKey !== undefined && options.apiKey.trim().length > 0) {
      headers.authorization = `Bearer ${options.apiKey.trim()}`;
    }
    response = await fetchImpl(targetUrl.toString(), {
      method: 'POST',
      redirect: 'error',
      signal: controller.signal,
      headers,
      body: JSON.stringify({
        model: options.modelId.trim(),
        input: normalized.text,
        voice: options.voiceId.trim(),
        response_format: 'wav',
        language: options.language,
        ...(options.purpose === undefined ? {} : { purpose: options.purpose }),
        ...(options.referenceAudioSha256 === undefined
          ? {}
          : { reference_audio_sha256: options.referenceAudioSha256 }),
      }),
    });
  } catch (error) {
    clearTimeout(timer);
    if (options.cancelled?.()) {
      throw new SpeechWorkerError('CANCELED', 'Speech synthesis canceled');
    }
    throw new SpeechWorkerError(
      'NETWORK_ERROR',
      `Configured speech synthesis request failed: ${scrubSpeechSecrets(
        error instanceof Error ? error.message : String(error),
        options.apiKey,
      )}`,
    );
  }
  clearTimeout(timer);

  if (options.cancelled?.()) {
    throw new SpeechWorkerError('CANCELED', 'Speech synthesis canceled');
  }
  if (options.isConsentRevoked?.()) {
    throw new SpeechWorkerError(
      'CONSENT_DENIED',
      'Speech synthesis consent revoked at synthesis time',
    );
  }

  if (!response.ok) {
    const detail = await readSafeErrorDetail(response, options.apiKey);
    throw new SpeechWorkerError(
      response.status === 400 || response.status === 422 ? 'INCOMPATIBLE_REQUEST' : 'NETWORK_ERROR',
      `Configured speech API returned HTTP ${response.status}${detail ? `: ${detail}` : ''}`,
    );
  }

  const wavBytes = await readBoundedResponseBuffer(response, SPEECH_WAV_MAX_BYTES);
  if (options.cancelled?.()) {
    throw new SpeechWorkerError('CANCELED', 'Speech synthesis canceled');
  }
  if (options.isConsentRevoked?.()) {
    throw new SpeechWorkerError('CONSENT_DENIED', 'Speech synthesis consent revoked before commit');
  }

  let wavFormat: WavPcmFramingInfo;
  try {
    wavFormat = inspectWavPcmFraming(wavBytes);
  } catch (error) {
    throw new SpeechWorkerError(
      'INVALID_OUTPUT',
      error instanceof Error ? error.message : 'Configured speech API returned invalid WAV audio',
    );
  }

  const sha256 = createHash('sha256').update(wavBytes).digest('hex');
  return {
    executionMode: 'configured-api',
    endpointOrigin: targetUrl.origin,
    modelId: options.modelId.trim(),
    voiceId: options.voiceId.trim(),
    language: options.language,
    textSha256: normalized.sha256,
    zwnjCount: normalized.zwnjCount,
    wavBytes,
    sha256,
    bytes: wavBytes.byteLength,
    durationUs: wavFormat.durationUs,
    wavFormat,
  };
}

function enforceConfiguredTransferConsent(
  consent: ConfiguredSpeechTransferConsent | undefined,
  endpointOrigin: string,
  textSha256: string,
  isConsentRevoked?: () => boolean,
): void {
  if (consent === undefined || !consent.acknowledged) {
    throw new SpeechWorkerError(
      'CONSENT_DENIED',
      'Explicit transfer consent is required before sending speech text to a configured API',
    );
  }
  if (consent.revoked || isConsentRevoked?.()) {
    throw new SpeechWorkerError('CONSENT_DENIED', 'Configured speech transfer consent was revoked');
  }
  let consentOrigin: string;
  try {
    consentOrigin = new URL(consent.endpointOrigin).origin;
  } catch {
    throw new SpeechWorkerError('CONSENT_DENIED', 'Transfer consent endpointOrigin is invalid');
  }
  if (consentOrigin !== endpointOrigin) {
    throw new SpeechWorkerError(
      'CONSENT_DENIED',
      `Transfer consent endpoint '${consentOrigin}' does not match '${endpointOrigin}'`,
    );
  }
  if (consent.textSha256 !== undefined && consent.textSha256 !== textSha256) {
    throw new SpeechWorkerError(
      'CONSENT_DENIED',
      'Transfer consent text digest does not match synthesized input text',
    );
  }
}

function enforceCloningConsent(
  consent: SpeechCloningConsentInput | undefined,
  voiceId: string,
  referenceSha256: string,
  isConsentRevoked?: () => boolean,
): void {
  if (consent === undefined || !consent.acknowledged) {
    throw new SpeechWorkerError(
      'CONSENT_DENIED',
      'Explicit voice-cloning consent is required when supplying reference audio',
    );
  }
  if (consent.revoked || isConsentRevoked?.()) {
    throw new SpeechWorkerError('CONSENT_DENIED', 'Voice-cloning consent was revoked');
  }
  const consentedSpeaker = consent.speakerId?.trim() ?? '';
  if (consentedSpeaker.length === 0 || consentedSpeaker !== voiceId.trim()) {
    throw new SpeechWorkerError(
      'CONSENT_DENIED',
      'Voice-cloning consent must explicitly bind speakerId matching the target voice',
    );
  }
  const consentedSha = consent.referenceSha256?.trim().toLowerCase() ?? '';
  if (!/^[a-f0-9]{64}$/u.test(consentedSha) || consentedSha !== referenceSha256) {
    throw new SpeechWorkerError(
      'CONSENT_DENIED',
      'Voice-cloning consent must bind an exact matching referenceSha256 digest',
    );
  }
  if (consent.scope !== 'single-synthesis' && consent.scope !== 'project-takes') {
    throw new SpeechWorkerError(
      'CONSENT_DENIED',
      'Voice-cloning consent requires an explicit scope (single-synthesis or project-takes)',
    );
  }
}

async function readBoundedResponseBuffer(response: Response, maxBytes: number): Promise<Buffer> {
  const contentLength = response.headers.get('content-length');
  if (contentLength !== null) {
    const parsedLength = Number(contentLength);
    if (Number.isFinite(parsedLength) && parsedLength > maxBytes) {
      throw new SpeechWorkerError(
        'INVALID_OUTPUT',
        `Configured speech response exceeds maximum allowed ${maxBytes} bytes`,
      );
    }
  }
  if (response.body === null) {
    return Buffer.from(await response.arrayBuffer());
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
      throw new SpeechWorkerError(
        'INVALID_OUTPUT',
        `Configured speech response exceeds maximum allowed ${maxBytes} bytes`,
      );
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks, total);
}

export function scrubSpeechSecrets(text: string, apiKey?: string): string {
  let cleaned = text.replace(/[\r\n]+/gu, ' ').trim();
  const secret = apiKey?.trim();
  if (secret && secret.length >= 4) {
    cleaned = cleaned.split(secret).join('[redacted-key]');
  }
  cleaned = cleaned.replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{4,}/giu, 'Bearer [redacted-key]');
  return cleaned.replace(/\bsk-[A-Za-z0-9_-]{8,}/gu, '[redacted-key]');
}

async function readSafeErrorDetail(response: Response, apiKey?: string): Promise<string> {
  try {
    const raw = (await response.text()).slice(0, 256);
    return scrubSpeechSecrets(raw, apiKey);
  } catch {
    return '';
  }
}

function hasUnpairedSurrogate(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      index += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

function countGraphemes(value: string): number {
  const Segmenter = (Intl as { Segmenter?: typeof Intl.Segmenter }).Segmenter;
  if (typeof Segmenter === 'function') {
    const segmenter = new Segmenter('en', { granularity: 'grapheme' });
    let count = 0;
    for (const _segment of segmenter.segment(value)) {
      count += 1;
    }
    return count;
  }
  return Array.from(value).length;
}
