/**
 * Zero-LLM, zero-dependency compact beat & timeline grounding utilities.
 *
 * Formatting and context-compaction patterns are adapted from Google Creative
 * Lab's `gemjam` (`formatClipCompact` and `buildSongContext`, Apache-2.0,
 * Copyright 2026 Google LLC) and re-authored for JOY Media:
 * - Integer microsecond `TimeUs` precision (`Number.isSafeInteger`).
 * - Honest audio measurement reporting (never fabricating BPM when
 *   `silent === true` or `hasBeatGrid === false`).
 * - Strict UTF-8 byte ceilings on Unicode code-point boundaries so Persian
 *   multi-byte characters and literal `U+200C` ZWNJ are never corrupted.
 */

import {
  buildBeatEnvelope,
  extractAudioObservationWindow,
  MAX_AUDIO_ENVELOPE_POINTS,
  MAX_AUDIO_ENVELOPE_SAMPLE_VISITS,
  MAX_AUDIO_OBSERVATION_SAMPLES_PER_CHANNEL,
} from '@joy-media/audio-core';

export const COMPACT_BEAT_DEFAULT_MAX_BYTES = 320 as const;
export const COMPACT_TIMELINE_4K_MAX_BYTES = 560 as const;
export const COMPACT_TIMELINE_DEFAULT_MAX_BYTES = 1100 as const;
export const DEFAULT_BEAT_SNAP_TOLERANCE_US = 80_000 as const;

export const COMPACT_TIMELINE_GROUNDING_HEADER =
  '[TIMELINE GROUNDED — ground cuts, motion cues, and openfilm-0.1 beat sync in these exact IDs and measured timestamps; do not invent unmeasured beats]' as const;

export interface BeatOnsetInputLike {
  readonly sourceTimeUs: number;
  readonly compositionTimeUs?: number | undefined;
  readonly strength?: number | undefined;
}

export interface BeatEnvelopeInputLike {
  readonly silent?: boolean | undefined;
  readonly hasBeatGrid?: boolean | undefined;
  readonly beatTimesUs: readonly number[];
  readonly beatIntervalUs?: number | undefined;
  readonly confidence?: number | undefined;
  readonly onsets?: readonly BeatOnsetInputLike[] | undefined;
}

export interface CompactBeatEnvelopeInput extends BeatEnvelopeInputLike {
  readonly label?: string | undefined;
  readonly durationUs?: number | undefined;
}

export interface FormatBeatCompactOptions {
  readonly maxBytes?: number | undefined;
  readonly maxBeats?: number | undefined;
  readonly maxOnsets?: number | undefined;
  readonly precision?: number | undefined;
}

export interface CompactClipSummary {
  readonly id: string;
  readonly startUs: number;
  readonly durationUs: number;
  readonly label?: string | undefined;
  readonly kind?: string | undefined;
}

export interface CompactTrackSummary {
  readonly id: string;
  readonly kind?: string | undefined;
  readonly label?: string | undefined;
  readonly clips: readonly CompactClipSummary[];
}

export interface CompactMarkerSummary {
  readonly id?: string | undefined;
  readonly timeUs: number;
  readonly label?: string | undefined;
}

export interface CompactWavAudioSourceInput {
  readonly label?: string | undefined;
  readonly wavBytes: Uint8Array;
  readonly sourceStartUs?: number | undefined;
  readonly durationUs?: number | undefined;
  readonly compositionStartUs?: number | undefined;
}

export interface CompactTimelineGroundingInput {
  readonly projectId?: string | undefined;
  readonly revision?: string | undefined;
  readonly width: number;
  readonly height: number;
  readonly fps: { readonly num: number; readonly den: number };
  readonly durationUs: number;
  readonly playheadUs?: number | undefined;
  readonly tracks?: readonly CompactTrackSummary[] | undefined;
  readonly markers?: readonly CompactMarkerSummary[] | undefined;
  readonly beat?: CompactBeatEnvelopeInput | readonly CompactBeatEnvelopeInput[] | undefined;
  readonly wavSources?: readonly CompactWavAudioSourceInput[] | undefined;
}

export type CompactGroundingBudgetTier = '4k' | 'standard';

export interface BuildTimelineCompactOptions {
  readonly budgetTier?: CompactGroundingBudgetTier | undefined;
  readonly maxBytes?: number | undefined;
  readonly includeHeader?: boolean | undefined;
}

export interface SnapTimeUsToBeatOptions {
  readonly toleranceUs?: number | undefined;
  readonly allowOnsetFallback?: boolean | undefined;
}

export interface SnapTimeUsToBeatResult {
  readonly snappedTimeUs: number;
  readonly snapped: boolean;
  readonly deltaUs: number;
  readonly beatIndex: number;
}

const UTF8_ENCODER = new TextEncoder();

function measureUtf8Bytes(text: string): number {
  return UTF8_ENCODER.encode(text).byteLength;
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  if (value <= 0) return 0;
  if (value >= 1) return 1;
  return value;
}

function normalizeBudgetBytes(value: number | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  if (!Number.isFinite(value) || value <= 0) return 0;
  return Math.floor(value);
}

function normalizePositiveLimit(value: number | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  if (!Number.isFinite(value) || value <= 0) return 0;
  return Math.floor(value);
}

function formatSecFixed2(timeUs: number): string {
  const sec = Number.isFinite(timeUs) ? Math.max(0, timeUs) / 1_000_000 : 0;
  return sec.toFixed(2);
}

function formatSecCompact(timeUs: number, precision: number): string {
  const digits = Number.isFinite(precision) ? Math.max(0, Math.min(6, Math.floor(precision))) : 3;
  const sec = Number.isFinite(timeUs) ? Math.max(0, timeUs) / 1_000_000 : 0;
  if (digits === 0) return Math.round(sec).toString();
  const fixed = sec.toFixed(digits);
  return fixed.replace(/\.?0+$/, '');
}

function formatFps(fps: { readonly num: number; readonly den: number }): string {
  if (!Number.isFinite(fps.num) || !Number.isFinite(fps.den) || fps.num <= 0 || fps.den <= 0) {
    return '0fps';
  }
  const value = fps.num / fps.den;
  if (Math.abs(value - Math.round(value)) < 1e-6) {
    return `${Math.round(value)}fps`;
  }
  return `${value.toFixed(2).replace(/\.?0+$/, '')}fps`;
}

/**
 * Truncates `text` to at most `maxBytes` UTF-8 bytes strictly on Unicode
 * code-point boundaries so multi-byte characters (e.g. Persian script and
 * `U+200C` ZWNJ) are never split into replacement characters (`U+FFFD`).
 */
export function truncateUtf8PreservingCodePoints(
  text: string,
  maxBytes: number,
  suffix = '...',
): string {
  const limit = normalizeBudgetBytes(maxBytes, 0);
  if (limit <= 0 || text.length === 0) return '';
  if (measureUtf8Bytes(text) <= limit) return text;

  const suffixBytes = suffix.length > 0 ? measureUtf8Bytes(suffix) : 0;
  const useSuffix = suffix.length > 0 && suffixBytes < limit;
  const bodyBudget = useSuffix ? limit - suffixBytes : limit;

  let out = '';
  let usedBytes = 0;
  for (const ch of text) {
    const chBytes = measureUtf8Bytes(ch);
    if (usedBytes + chBytes > bodyBudget) break;
    out += ch;
    usedBytes += chBytes;
  }
  return useSuffix ? `${out}${suffix}` : out;
}

/**
 * Strips ASCII/C1 control characters and normalizes line breaks (`\r`, `\n`,
 * `\t`, `U+2028`, `U+2029`) to single spaces while preserving `U+200C` (ZWNJ)
 * and `U+200D` (ZWJ) verbatim.
 */
export function sanitizeGroundingLabel(raw: string, maxChars = 64): string {
  const charLimit = normalizePositiveLimit(maxChars, 64);
  if (charLimit <= 0 || raw.length === 0) return '';

  let cleaned = '';
  let lastWasSpace = false;

  for (const ch of raw) {
    const cp = ch.codePointAt(0);
    if (cp === undefined) continue;

    // Preserve ZWNJ (U+200C) and ZWJ (U+200D) verbatim.
    if (cp === 0x200c || cp === 0x200d) {
      cleaned += ch;
      lastWasSpace = false;
      continue;
    }

    // Replace line breaks and tabs with a single collapsible ASCII space.
    if (
      cp === 0x09 ||
      cp === 0x0a ||
      cp === 0x0b ||
      cp === 0x0c ||
      cp === 0x0d ||
      cp === 0x20 ||
      cp === 0x2028 ||
      cp === 0x2029
    ) {
      if (!lastWasSpace && cleaned.length > 0) {
        cleaned += ' ';
        lastWasSpace = true;
      }
      continue;
    }

    // Strip NUL, remaining C0 control chars, DEL, and C1 control chars.
    if (cp < 0x20 || cp === 0x7f || (cp >= 0x80 && cp <= 0x9f)) {
      continue;
    }

    cleaned += ch;
    lastWasSpace = false;
  }

  if (lastWasSpace && cleaned.endsWith(' ')) {
    cleaned = cleaned.slice(0, -1);
  }

  let count = 0;
  let bounded = '';
  for (const ch of cleaned) {
    if (count >= charLimit) break;
    bounded += ch;
    count += 1;
  }
  return bounded.trim();
}

function buildBeatTag(label: string | undefined): string {
  if (!label) return '';
  const clean = sanitizeGroundingLabel(label, 32);
  return clean.length > 0 ? `[${clean}]` : '';
}

function extractSortedFiniteNonNegativeUs(values: readonly number[]): number[] {
  const valid: number[] = [];
  for (const value of values) {
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
      valid.push(value);
    }
  }
  valid.sort((a, b) => a - b);
  const deduped: number[] = [];
  for (const value of valid) {
    const prev = deduped[deduped.length - 1];
    if (prev === undefined || value - prev >= 1) {
      deduped.push(value);
    }
  }
  return deduped;
}

/**
 * Formats a `BeatEnvelopeEstimate` (or structurally compatible input) into a
 * single-line grounded summary bounded to `<= maxBytes` UTF-8 bytes.
 *
 * Honesty rules:
 * - When `silent === true`, emits `BEAT[...]: silent`.
 * - When `hasBeatGrid !== true` or `beatIntervalUs` is missing/non-positive,
 *   emits `BEAT[...]: no-grid, onsets=...` and NEVER fabricates a BPM.
 */
export function formatBeatCompact(
  envelope: CompactBeatEnvelopeInput,
  options: FormatBeatCompactOptions = {},
): string {
  const maxBytes = normalizeBudgetBytes(options.maxBytes, COMPACT_BEAT_DEFAULT_MAX_BYTES);
  if (maxBytes <= 0) return '';

  const maxBeats = normalizePositiveLimit(options.maxBeats, 16);
  const maxOnsets = normalizePositiveLimit(options.maxOnsets, 12);
  const precision = options.precision ?? 3;
  const tag = buildBeatTag(envelope.label);

  if (envelope.silent === true) {
    return truncateUtf8PreservingCodePoints(`BEAT${tag}: silent`, maxBytes);
  }

  const hasValidGrid =
    envelope.hasBeatGrid === true &&
    typeof envelope.beatIntervalUs === 'number' &&
    Number.isFinite(envelope.beatIntervalUs) &&
    envelope.beatIntervalUs > 0;

  if (hasValidGrid) {
    const sortedBeats = extractSortedFiniteNonNegativeUs(envelope.beatTimesUs);
    const bpm = Math.round(60_000_000 / (envelope.beatIntervalUs as number));
    const firstBeatSec = ((sortedBeats[0] ?? 0) / 1_000_000).toFixed(3);
    const confPct = Math.round(clamp01(envelope.confidence ?? 0) * 100);
    const basePrefix = `BEAT${tag}: ${bpm} BPM, first=${firstBeatSec}s, conf=${confPct}%`;

    if (sortedBeats.length === 0 || maxBeats === 0) {
      return truncateUtf8PreservingCodePoints(basePrefix, maxBytes);
    }

    const listIntro = `${basePrefix}, beats=`;
    if (measureUtf8Bytes(listIntro) >= maxBytes) {
      return truncateUtf8PreservingCodePoints(basePrefix, maxBytes);
    }

    const cap = Math.min(sortedBeats.length, maxBeats);
    let body = listIntro;
    let shown = 0;

    for (let i = 0; i < cap; i += 1) {
      const beatUs = sortedBeats[i];
      if (beatUs === undefined) break;
      const token = formatSecCompact(beatUs, precision);
      const separator = shown > 0 ? ',' : '';
      const remainingAfter = sortedBeats.length - (shown + 1);
      const tail = remainingAfter > 0 ? `,+${remainingAfter}` : '';
      const candidate = `${body}${separator}${token}${tail}`;
      if (measureUtf8Bytes(candidate) > maxBytes) {
        break;
      }
      body = `${body}${separator}${token}`;
      shown += 1;
    }

    if (shown === 0) {
      const overflowSummary = `${basePrefix}, beats=+${sortedBeats.length}`;
      if (measureUtf8Bytes(overflowSummary) <= maxBytes) {
        return overflowSummary;
      }
      return truncateUtf8PreservingCodePoints(basePrefix, maxBytes);
    }

    const remaining = sortedBeats.length - shown;
    const finalLine = remaining > 0 ? `${body},+${remaining}` : body;
    return truncateUtf8PreservingCodePoints(finalLine, maxBytes);
  }

  // Honest irregular / non-grid onset summary — never claims a BPM.
  const validOnsets: Array<{ readonly timeUs: number; readonly strength: number | undefined }> = [];
  if (envelope.onsets) {
    for (const onset of envelope.onsets) {
      const timeUs = onset.compositionTimeUs ?? onset.sourceTimeUs;
      if (typeof timeUs === 'number' && Number.isFinite(timeUs) && timeUs >= 0) {
        const strength =
          typeof onset.strength === 'number' && Number.isFinite(onset.strength)
            ? clamp01(onset.strength)
            : undefined;
        validOnsets.push({ timeUs, strength });
      }
    }
  }
  validOnsets.sort((a, b) => a.timeUs - b.timeUs);

  const count = validOnsets.length;
  const basePrefix = `BEAT${tag}: no-grid, onsets=${count}`;
  if (count === 0 || maxOnsets === 0) {
    return truncateUtf8PreservingCodePoints(basePrefix, maxBytes);
  }

  const listIntro = `${basePrefix} (`;
  if (measureUtf8Bytes(`${listIntro})`) > maxBytes) {
    return truncateUtf8PreservingCodePoints(basePrefix, maxBytes);
  }

  const cap = Math.min(count, maxOnsets);
  let body = listIntro;
  let shown = 0;

  for (let i = 0; i < cap; i += 1) {
    const onset = validOnsets[i];
    if (!onset) break;
    const secToken = formatSecCompact(onset.timeUs, precision);
    const strengthToken = onset.strength !== undefined ? `^${onset.strength.toFixed(2)}` : '';
    const token = `${secToken}${strengthToken}`;
    const separator = shown > 0 ? ',' : '';
    const remainingAfter = count - (shown + 1);
    const tail = remainingAfter > 0 ? `,+${remainingAfter})` : ')';
    const candidate = `${body}${separator}${token}${tail}`;
    if (measureUtf8Bytes(candidate) > maxBytes) {
      break;
    }
    body = `${body}${separator}${token}`;
    shown += 1;
  }

  if (shown === 0) {
    return truncateUtf8PreservingCodePoints(basePrefix, maxBytes);
  }

  const remaining = count - shown;
  const finalLine = remaining > 0 ? `${body},+${remaining})` : `${body})`;
  return truncateUtf8PreservingCodePoints(finalLine, maxBytes);
}

function formatClipToken(clip: CompactClipSummary, maxLabelChars = 40): string {
  const id = sanitizeGroundingLabel(clip.id, 32) || 'clip';
  const startSec = formatSecFixed2(clip.startUs);
  const endUs =
    (Number.isFinite(clip.startUs) ? Math.max(0, clip.startUs) : 0) +
    (Number.isFinite(clip.durationUs) ? Math.max(0, clip.durationUs) : 0);
  const endSec = formatSecFixed2(endUs);
  const rawLabel = clip.label ? sanitizeGroundingLabel(clip.label, maxLabelChars) : '';
  const safeLabel = rawLabel.replace(/"/g, "'");
  return safeLabel.length > 0
    ? `${id}@${startSec}..${endSec}s "${safeLabel}"`
    : `${id}@${startSec}..${endSec}s`;
}

function formatTrackLineWithinBudget(track: CompactTrackSummary, maxBytes: number): string | null {
  if (maxBytes <= 0) return null;
  const trackId = sanitizeGroundingLabel(track.id, 24) || 'T';
  const prefix = `${trackId}:`;

  if (track.clips.length === 0) {
    const emptyLine = `${prefix}(empty)`;
    return measureUtf8Bytes(emptyLine) <= maxBytes ? emptyLine : null;
  }

  if (measureUtf8Bytes(prefix) >= maxBytes) return null;

  let line = prefix;
  let shown = 0;

  for (let i = 0; i < track.clips.length; i += 1) {
    const clip = track.clips[i];
    if (!clip) continue;
    const token = formatClipToken(clip);
    const sep = shown > 0 ? '; ' : '';
    const remainingAfter = track.clips.length - (shown + 1);
    const tail = remainingAfter > 0 ? ` (+${remainingAfter})` : '';
    const candidate = `${line}${sep}${token}${tail}`;

    if (measureUtf8Bytes(candidate) <= maxBytes) {
      line = `${line}${sep}${token}`;
      shown += 1;
      continue;
    }

    // If this is the very first clip and its label made it slightly too long,
    // retry with a UTF-8 code-point-safe shortened label so the clip ID and
    // timestamps stay grounded.
    if (shown === 0) {
      const bareToken = formatClipToken({ ...clip, label: undefined });
      const bareCandidate = `${line}${bareToken}${tail}`;
      if (measureUtf8Bytes(bareCandidate) <= maxBytes) {
        if (clip.label) {
          const cleanLabel = sanitizeGroundingLabel(clip.label, 40).replace(/"/g, "'");
          const overhead = measureUtf8Bytes(`${line}${bareToken} ""${tail}`);
          const availForLabel = maxBytes - overhead;
          if (availForLabel >= 6 && cleanLabel.length > 0) {
            const shortLabel = truncateUtf8PreservingCodePoints(cleanLabel, availForLabel);
            if (shortLabel.length > 0) {
              line = `${line}${bareToken} "${shortLabel}"`;
              shown += 1;
              continue;
            }
          }
        }
        line = `${line}${bareToken}`;
        shown += 1;
      }
    }
    break;
  }

  if (shown === 0) {
    const summaryOnly = `${prefix}(+${track.clips.length})`;
    return measureUtf8Bytes(summaryOnly) <= maxBytes ? summaryOnly : null;
  }

  const remaining = track.clips.length - shown;
  return remaining > 0 ? `${line} (+${remaining})` : line;
}

function formatMarkersLineWithinBudget(
  markers: readonly CompactMarkerSummary[],
  maxBytes: number,
): string | null {
  if (markers.length === 0 || maxBytes <= 0) return null;
  const prefix = 'MARKERS: ';
  if (measureUtf8Bytes(prefix) >= maxBytes) return null;

  let line = prefix;
  let shown = 0;

  for (let i = 0; i < markers.length; i += 1) {
    const marker = markers[i];
    if (!marker) continue;
    const idPart = marker.id ? `${sanitizeGroundingLabel(marker.id, 24)}@` : '';
    const timePart = `${formatSecFixed2(marker.timeUs)}s`;
    const labelClean = marker.label
      ? sanitizeGroundingLabel(marker.label, 32).replace(/"/g, "'")
      : '';
    const token =
      labelClean.length > 0 ? `${idPart}${timePart} "${labelClean}"` : `${idPart}${timePart}`;
    const sep = shown > 0 ? ', ' : '';
    const remainingAfter = markers.length - (shown + 1);
    const tail = remainingAfter > 0 ? `, +${remainingAfter}` : '';
    const candidate = `${line}${sep}${token}${tail}`;

    if (measureUtf8Bytes(candidate) > maxBytes) {
      break;
    }
    line = `${line}${sep}${token}`;
    shown += 1;
  }

  if (shown === 0) {
    const compactOnly = `MARKERS: +${markers.length}`;
    return measureUtf8Bytes(compactOnly) <= maxBytes ? compactOnly : null;
  }

  const remaining = markers.length - shown;
  return remaining > 0 ? `${line}, +${remaining}` : line;
}

function buildBeatLinesWithinBudget(
  beatInput: CompactBeatEnvelopeInput | readonly CompactBeatEnvelopeInput[] | undefined,
  maxBytes: number,
): string[] {
  if (!beatInput || maxBytes <= 0) return [];
  const envelopes: readonly CompactBeatEnvelopeInput[] = Array.isArray(beatInput)
    ? beatInput
    : [beatInput];
  if (envelopes.length === 0) return [];

  const lines: string[] = [];
  let usedBytes = 0;

  for (let i = 0; i < envelopes.length; i += 1) {
    const env = envelopes[i];
    if (!env) continue;
    const remainingEnvelopes = envelopes.length - i;
    const newlineCost = lines.length > 0 ? 1 : 0;
    const avail = maxBytes - usedBytes - newlineCost;
    if (avail < 12) break;

    const share =
      remainingEnvelopes === 1
        ? Math.min(COMPACT_BEAT_DEFAULT_MAX_BYTES, avail)
        : Math.min(
            COMPACT_BEAT_DEFAULT_MAX_BYTES,
            Math.max(48, Math.floor(avail / remainingEnvelopes)),
          );

    const formatted = formatBeatCompact(env, { maxBytes: Math.min(share, avail) });
    if (formatted.length === 0) break;

    const formattedBytes = measureUtf8Bytes(formatted);
    if (usedBytes + newlineCost + formattedBytes > maxBytes) break;

    lines.push(formatted);
    usedBytes += newlineCost + formattedBytes;
  }

  return lines;
}

function readAscii4(bytes: Uint8Array, offset: number): string {
  return String.fromCharCode(
    bytes[offset] ?? 0,
    bytes[offset + 1] ?? 0,
    bytes[offset + 2] ?? 0,
    bytes[offset + 3] ?? 0,
  );
}

/**
 * Decodes an in-memory PCM RIFF/WAVE buffer (8/16/24-bit integer PCM or 32-bit
 * IEEE float PCM) into a bounded mono observation window (`<= MAX_AUDIO_ENVELOPE_SAMPLE_VISITS`)
 * and extracts a deterministic `CompactBeatEnvelopeInput` via `@joy-media/audio-core`.
 * Returns `undefined` when `wavBytes` is not a valid readable PCM WAV buffer.
 */
export function extractBeatEnvelopeFromPcmWavBytes(
  wavBytes: Uint8Array,
  options: {
    readonly label?: string | undefined;
    readonly sourceStartUs?: number | undefined;
    readonly durationUs?: number | undefined;
    readonly compositionStartUs?: number | undefined;
  } = {},
): CompactBeatEnvelopeInput | undefined {
  if (wavBytes.byteLength < 44) return undefined;
  if (readAscii4(wavBytes, 0) !== 'RIFF' || readAscii4(wavBytes, 8) !== 'WAVE') {
    return undefined;
  }
  const view = new DataView(wavBytes.buffer, wavBytes.byteOffset, wavBytes.byteLength);
  let audioFormat = 0;
  let numChannels = 0;
  let sampleRate = 0;
  let bitsPerSample = 0;
  let dataOffset = -1;
  let dataSize = 0;

  let cursor = 12;
  while (cursor + 8 <= wavBytes.byteLength) {
    const chunkId = readAscii4(wavBytes, cursor);
    const chunkSize = view.getUint32(cursor + 4, true);
    const bodyStart = cursor + 8;
    const boundedSize = Math.min(chunkSize, Math.max(0, wavBytes.byteLength - bodyStart));
    if (chunkId === 'fmt ' && boundedSize >= 16) {
      audioFormat = view.getUint16(bodyStart, true);
      numChannels = view.getUint16(bodyStart + 2, true);
      sampleRate = view.getUint32(bodyStart + 4, true);
      bitsPerSample = view.getUint16(bodyStart + 14, true);
      if (audioFormat === 0xfffe && boundedSize >= 40) {
        audioFormat = view.getUint16(bodyStart + 24, true);
      }
    } else if (chunkId === 'data') {
      dataOffset = bodyStart;
      dataSize = boundedSize;
      break;
    }
    const paddedSize = chunkSize + (chunkSize & 1);
    if (paddedSize < 0 || bodyStart + paddedSize <= cursor) break;
    cursor = bodyStart + paddedSize;
  }

  if (
    dataOffset < 0 ||
    dataSize <= 0 ||
    numChannels < 1 ||
    numChannels > 16 ||
    sampleRate < 8_000 ||
    sampleRate > 384_000
  ) {
    return undefined;
  }
  const isIntPcm =
    audioFormat === 1 && (bitsPerSample === 8 || bitsPerSample === 16 || bitsPerSample === 24);
  const isFloatPcm = audioFormat === 3 && bitsPerSample === 32;
  if (!isIntPcm && !isFloatPcm) return undefined;

  const bytesPerSample = bitsPerSample / 8;
  const blockAlign = bytesPerSample * numChannels;
  if (blockAlign <= 0) return undefined;
  const totalFrames = Math.floor(dataSize / blockAlign);
  if (totalFrames <= 0) return undefined;

  const sourceStartUs =
    typeof options.sourceStartUs === 'number' &&
    Number.isFinite(options.sourceStartUs) &&
    options.sourceStartUs > 0
      ? Math.floor(options.sourceStartUs)
      : 0;
  const startFrame = Math.min(totalFrames, Math.floor((sourceStartUs * sampleRate) / 1_000_000));
  const availableFrames = totalFrames - startFrame;
  if (availableFrames <= 0) return undefined;

  const requestedFrames =
    typeof options.durationUs === 'number' &&
    Number.isFinite(options.durationUs) &&
    options.durationUs > 0
      ? Math.min(
          availableFrames,
          Math.max(1, Math.floor((options.durationUs * sampleRate) / 1_000_000)),
        )
      : availableFrames;

  // Strictly cap extracted mono samples within MAX_AUDIO_OBSERVATION_SAMPLES_PER_CHANNEL
  // (<= 256,000 samples) by striding deterministically across any audio duration.
  const maxSamples = Math.min(256_000, MAX_AUDIO_OBSERVATION_SAMPLES_PER_CHANNEL);
  const stride = Math.max(1, Math.ceil(requestedFrames / maxSamples));
  const effectiveSampleRate = Math.max(1, Math.round(sampleRate / stride));
  const outLen = Math.min(maxSamples, Math.ceil(requestedFrames / stride));
  if (outLen <= 0) return undefined;

  const mono = new Float32Array(outLen);
  for (let i = 0; i < outLen; i += 1) {
    const frameIndex = startFrame + i * stride;
    if (frameIndex >= totalFrames) break;
    const frameByteOffset = dataOffset + frameIndex * blockAlign;
    let sum = 0;
    for (let ch = 0; ch < numChannels; ch += 1) {
      const sampleOffset = frameByteOffset + ch * bytesPerSample;
      if (sampleOffset + bytesPerSample > wavBytes.byteLength) break;
      if (isFloatPcm) {
        const s = view.getFloat32(sampleOffset, true);
        sum += Number.isFinite(s) ? Math.max(-1, Math.min(1, s)) : 0;
      } else if (bitsPerSample === 16) {
        sum += view.getInt16(sampleOffset, true) / 32768;
      } else if (bitsPerSample === 8) {
        sum += (view.getUint8(sampleOffset) - 128) / 128;
      } else if (bitsPerSample === 24) {
        const b0 = wavBytes[sampleOffset] ?? 0;
        const b1 = wavBytes[sampleOffset + 1] ?? 0;
        const b2 = wavBytes[sampleOffset + 2] ?? 0;
        let v = b0 | (b1 << 8) | (b2 << 16);
        if (v & 0x800000) v |= ~0xffffff;
        sum += v / 8388608;
      }
    }
    mono[i] = sum / numChannels;
  }

  const windowDurationUs = Math.max(1, Math.round((outLen / effectiveSampleRate) * 1_000_000));
  const compositionStartUs =
    typeof options.compositionStartUs === 'number' &&
    Number.isFinite(options.compositionStartUs) &&
    options.compositionStartUs >= 0
      ? Math.floor(options.compositionStartUs)
      : 0;
  try {
    const window = extractAudioObservationWindow(
      { sampleRate: effectiveSampleRate, channelData: [mono], sourceOffsetUs: 0 },
      { sourceStartUs: 0, durationUs: windowDurationUs },
    );
    const baseFrame = Math.max(16, Math.min(2048, Math.round(effectiveSampleRate * 0.025)));
    const hopSamples = Math.max(
      8,
      Math.round(baseFrame / 2),
      Math.ceil(window.sampleCount / MAX_AUDIO_ENVELOPE_POINTS),
    );
    const pointCount =
      window.sampleCount === 0 ? 0 : Math.floor((window.sampleCount - 1) / hopSamples) + 1;
    const maxFrameForWork =
      pointCount > 0
        ? Math.max(1, Math.floor(MAX_AUDIO_ENVELOPE_SAMPLE_VISITS / pointCount))
        : baseFrame;
    const frameSizeSamples = Math.min(maxFrameForWork, Math.max(baseFrame, hopSamples));
    const estimate = buildBeatEnvelope(window, { frameSizeSamples, hopSamples });
    return {
      ...(options.label === undefined ? {} : { label: options.label }),
      durationUs: windowDurationUs,
      silent: estimate.silent,
      hasBeatGrid: estimate.hasBeatGrid,
      beatTimesUs: estimate.beatTimesUs.map((t) => t + compositionStartUs),
      ...(estimate.beatIntervalUs === undefined ? {} : { beatIntervalUs: estimate.beatIntervalUs }),
      confidence: estimate.confidence,
      onsets: estimate.onsets.map((o) => ({
        sourceTimeUs: o.sourceTimeUs + sourceStartUs,
        compositionTimeUs: (o.compositionTimeUs ?? o.sourceTimeUs) + compositionStartUs,
        strength: o.strength,
      })),
    };
  } catch {
    return undefined;
  }
}

/**
 * Builds a bounded, grounded timeline + beat summary string for LLM prompts
 * (`<= 560` UTF-8 bytes for `'4k'` tier, `<= 1100` UTF-8 bytes for `'standard'`).
 */
export function buildTimelineCompact(
  input: CompactTimelineGroundingInput,
  options: BuildTimelineCompactOptions = {},
): string {
  const defaultBudget =
    options.budgetTier === '4k'
      ? COMPACT_TIMELINE_4K_MAX_BYTES
      : COMPACT_TIMELINE_DEFAULT_MAX_BYTES;
  const maxBytes = normalizeBudgetBytes(options.maxBytes, defaultBudget);
  if (maxBytes <= 0) return '';

  const includeHeader = options.includeHeader !== false;
  const lines: string[] = [];
  let usedBytes = 0;

  const pushLine = (line: string): boolean => {
    const nl = lines.length > 0 ? 1 : 0;
    const lineBytes = measureUtf8Bytes(line);
    if (usedBytes + nl + lineBytes > maxBytes) return false;
    lines.push(line);
    usedBytes += nl + lineBytes;
    return true;
  };

  if (includeHeader) {
    if (!pushLine(COMPACT_TIMELINE_GROUNDING_HEADER)) {
      return truncateUtf8PreservingCodePoints(COMPACT_TIMELINE_GROUNDING_HEADER, maxBytes);
    }
  }

  const width = Number.isFinite(input.width) ? Math.max(0, Math.round(input.width)) : 0;
  const height = Number.isFinite(input.height) ? Math.max(0, Math.round(input.height)) : 0;
  const compParts: string[] = [
    `COMP: ${width}x${height}@${formatFps(input.fps)}`,
    `dur=${formatSecFixed2(input.durationUs)}s`,
  ];
  if (input.playheadUs !== undefined && Number.isFinite(input.playheadUs)) {
    compParts.push(`playhead=${formatSecFixed2(input.playheadUs)}s`);
  }
  if (input.projectId) {
    const cleanProject = sanitizeGroundingLabel(input.projectId, 32);
    if (cleanProject.length > 0) compParts.push(`id=${cleanProject}`);
  }
  if (input.revision) {
    const cleanRev = sanitizeGroundingLabel(input.revision, 24);
    if (cleanRev.length > 0) compParts.push(`rev=${cleanRev}`);
  }

  const compLine = compParts.join(' ');
  if (!pushLine(compLine)) {
    const remainingForComp = maxBytes - usedBytes - (lines.length > 0 ? 1 : 0);
    if (remainingForComp > 0) {
      pushLine(truncateUtf8PreservingCodePoints(compLine, remainingForComp));
    }
    return truncateUtf8PreservingCodePoints(lines.join('\n'), maxBytes);
  }

  // Reserve a fair slice for beat grounding first so huge clip lists never starve beat cues.
  const derivedWavBeats: CompactBeatEnvelopeInput[] = [];
  if (input.wavSources && input.wavSources.length > 0) {
    for (const src of input.wavSources) {
      const env = extractBeatEnvelopeFromPcmWavBytes(src.wavBytes, {
        label: src.label,
        sourceStartUs: src.sourceStartUs,
        durationUs: src.durationUs,
        compositionStartUs: src.compositionStartUs,
      });
      if (env !== undefined) derivedWavBeats.push(env);
    }
  }
  const explicitBeats: readonly CompactBeatEnvelopeInput[] = input.beat
    ? Array.isArray(input.beat)
      ? input.beat
      : [input.beat]
    : [];
  const combinedBeats =
    explicitBeats.length > 0 || derivedWavBeats.length > 0
      ? [...explicitBeats, ...derivedWavBeats]
      : undefined;

  const remainingAfterHeader = maxBytes - usedBytes;
  const beatReserve = combinedBeats
    ? Math.min(COMPACT_BEAT_DEFAULT_MAX_BYTES, Math.floor(remainingAfterHeader * 0.45))
    : 0;
  const beatLines = buildBeatLinesWithinBudget(combinedBeats, beatReserve);
  const beatTotalBytes = beatLines.length > 0 ? measureUtf8Bytes(beatLines.join('\n')) + 1 : 0;

  // Reserve a modest slice for markers so they are also represented when present.
  const markers = input.markers ?? [];
  const remainingForTracksAndMarkers = Math.max(0, maxBytes - usedBytes - beatTotalBytes);
  const markerReserve =
    markers.length > 0 ? Math.min(180, Math.floor(remainingForTracksAndMarkers * 0.25)) : 0;
  const markerLine =
    markerReserve > 0 ? formatMarkersLineWithinBudget(markers, markerReserve) : null;
  const markerBytes = markerLine !== null ? measureUtf8Bytes(markerLine) + 1 : 0;

  const tracks = input.tracks ?? [];
  let tracksBudget = Math.max(0, maxBytes - usedBytes - beatTotalBytes - markerBytes);

  if (tracks.length > 0 && tracksBudget > 0) {
    let tracksShown = 0;
    for (let i = 0; i < tracks.length; i += 1) {
      const track = tracks[i];
      if (!track) continue;
      const remainingTracks = tracks.length - i;
      const nl = 1;
      const overflowReserve = remainingTracks > 1 ? 18 : 0;
      const maxForThisTrack = tracksBudget - nl - overflowReserve;
      if (maxForThisTrack <= 0) break;

      const trackShare =
        remainingTracks === 1
          ? maxForThisTrack
          : Math.max(48, Math.floor(maxForThisTrack / Math.min(remainingTracks, 4)));
      const rendered = formatTrackLineWithinBudget(track, Math.min(trackShare, maxForThisTrack));
      if (rendered === null) break;

      const bytes = measureUtf8Bytes(rendered) + nl;
      if (bytes > tracksBudget) break;
      if (pushLine(rendered)) {
        tracksBudget -= bytes;
        tracksShown += 1;
      } else {
        break;
      }
    }

    const omittedTracks = tracks.length - tracksShown;
    if (omittedTracks > 0) {
      const omittedLine = `TRACKS: +${omittedTracks} more`;
      if (measureUtf8Bytes(omittedLine) + 1 <= tracksBudget) {
        pushLine(omittedLine);
      }
    }
  }

  if (markerLine !== null) {
    pushLine(markerLine);
  }

  for (const beatLine of beatLines) {
    pushLine(beatLine);
  }

  return truncateUtf8PreservingCodePoints(lines.join('\n'), maxBytes);
}

/**
 * Snaps an integer microsecond `timeUs` to the nearest observed beat in
 * `envelope.beatTimesUs` (or mapped `onsets[].compositionTimeUs` when
 * `allowOnsetFallback === true` and `beatTimesUs` is empty) within
 * `toleranceUs` (default `80_000` us = 80 ms).
 */
export function snapTimeUsToBeatEnvelope(
  timeUs: number,
  envelope: CompactBeatEnvelopeInput,
  options: SnapTimeUsToBeatOptions = {},
): SnapTimeUsToBeatResult {
  if (!Number.isSafeInteger(timeUs)) {
    throw new RangeError('timeUs must be a safe integer');
  }
  const toleranceUs = options.toleranceUs ?? DEFAULT_BEAT_SNAP_TOLERANCE_US;
  if (!Number.isSafeInteger(toleranceUs) || toleranceUs < 0) {
    throw new RangeError('toleranceUs must be a non-negative safe integer');
  }

  if (envelope.silent === true) {
    return { snappedTimeUs: timeUs, snapped: false, deltaUs: 0, beatIndex: -1 };
  }

  const candidates: Array<{ readonly timeUs: number; readonly index: number }> = [];

  if (envelope.beatTimesUs.length > 0) {
    for (let i = 0; i < envelope.beatTimesUs.length; i += 1) {
      const candidateUs = envelope.beatTimesUs[i];
      if (
        typeof candidateUs === 'number' &&
        Number.isSafeInteger(candidateUs) &&
        candidateUs >= 0
      ) {
        candidates.push({ timeUs: candidateUs, index: i });
      }
    }
  } else if (options.allowOnsetFallback === true && envelope.onsets) {
    for (let i = 0; i < envelope.onsets.length; i += 1) {
      const onset = envelope.onsets[i];
      const compUs = onset?.compositionTimeUs;
      if (typeof compUs === 'number' && Number.isSafeInteger(compUs) && compUs >= 0) {
        candidates.push({ timeUs: compUs, index: i });
      }
    }
  }

  if (candidates.length === 0) {
    return { snappedTimeUs: timeUs, snapped: false, deltaUs: 0, beatIndex: -1 };
  }

  let bestIndex = -1;
  let bestTimeUs = timeUs;
  let bestAbsDelta = Number.POSITIVE_INFINITY;

  for (const candidate of candidates) {
    const absDelta = Math.abs(candidate.timeUs - timeUs);
    if (absDelta < bestAbsDelta || (absDelta === bestAbsDelta && candidate.timeUs < bestTimeUs)) {
      bestAbsDelta = absDelta;
      bestTimeUs = candidate.timeUs;
      bestIndex = candidate.index;
    }
  }

  if (bestIndex === -1 || bestAbsDelta > toleranceUs) {
    return { snappedTimeUs: timeUs, snapped: false, deltaUs: 0, beatIndex: -1 };
  }

  return {
    snappedTimeUs: bestTimeUs,
    snapped: true,
    deltaUs: bestTimeUs - timeUs,
    beatIndex: bestIndex,
  };
}
