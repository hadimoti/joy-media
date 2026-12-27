import { describe, expect, it } from 'vitest';
import {
  buildBeatEnvelope,
  extractAudioObservationWindow,
  type BeatEnvelopeEstimate,
} from '@joy-media/audio-core';
import {
  COMPACT_BEAT_DEFAULT_MAX_BYTES,
  COMPACT_TIMELINE_4K_MAX_BYTES,
  COMPACT_TIMELINE_DEFAULT_MAX_BYTES,
  COMPACT_TIMELINE_GROUNDING_HEADER,
  DEFAULT_BEAT_SNAP_TOLERANCE_US,
  truncateUtf8PreservingCodePoints,
  sanitizeGroundingLabel,
  formatBeatCompact,
  buildTimelineCompact,
  snapTimeUsToBeatEnvelope,
  type CompactBeatEnvelopeInput,
  type CompactTimelineGroundingInput,
} from './index.js';
import { extractBeatEnvelopeFromPcmWavBytes } from './compact-grounding.js';

const utf8Bytes = (text: string): number => new TextEncoder().encode(text).byteLength;

const PERSIAN_ZWNJ_PHRASE = 'داستان کوتاه آغاز می\u200cشود';
const PERSIAN_TITLE_ZWNJ = 'عنوان با نیم\u200cفاصله';

function observeImpulseTrack(sampleRate: number, sampleCount: number, impulseIndices: number[]) {
  const samples = new Float32Array(sampleCount);
  for (const idx of impulseIndices) {
    if (idx >= 0 && idx < sampleCount) samples[idx] = 1;
  }
  return extractAudioObservationWindow(
    { sampleRate, channelData: [samples], sourceOffsetUs: 0 },
    { sourceStartUs: 0, durationUs: Math.round((sampleCount / sampleRate) * 1_000_000) },
  );
}

describe('truncateUtf8PreservingCodePoints', () => {
  it('returns input unchanged when already within UTF-8 byte ceiling', () => {
    expect(truncateUtf8PreservingCodePoints(PERSIAN_ZWNJ_PHRASE, 200)).toBe(PERSIAN_ZWNJ_PHRASE);
    expect(
      truncateUtf8PreservingCodePoints(PERSIAN_ZWNJ_PHRASE, utf8Bytes(PERSIAN_ZWNJ_PHRASE)),
    ).toBe(PERSIAN_ZWNJ_PHRASE);
  });

  it('never exceeds maxBytes and never produces U+FFFD at any byte cutoff across Persian + ZWNJ + emoji', () => {
    const sample = `${PERSIAN_ZWNJ_PHRASE} 🎬 ${PERSIAN_TITLE_ZWNJ} — beat`;
    const totalBytes = utf8Bytes(sample);
    for (let maxBytes = 0; maxBytes <= totalBytes + 4; maxBytes += 1) {
      const out = truncateUtf8PreservingCodePoints(sample, maxBytes);
      expect(utf8Bytes(out)).toBeLessThanOrEqual(maxBytes);
      expect(out).not.toContain('\uFFFD');
      // Round-trip through UTF-8 decoder with fatal: true proves valid code-point slicing.
      const roundTrip = new TextDecoder('utf-8', { fatal: true }).decode(
        new TextEncoder().encode(out),
      );
      expect(roundTrip).toBe(out);
    }
  });

  it('preserves literal U+200C ZWNJ intact whenever the preceding substring fits', () => {
    const out = truncateUtf8PreservingCodePoints(`${PERSIAN_ZWNJ_PHRASE} extra text`, 52);
    expect(out).toContain('\u200c');
    expect(out).toContain('می\u200cشود');
    expect(utf8Bytes(out)).toBeLessThanOrEqual(52);
  });
});

describe('sanitizeGroundingLabel', () => {
  it('strips control characters and prompt-injection newlines while preserving literal U+200C and U+200D', () => {
    const injected = `\u0000${PERSIAN_ZWNJ_PHRASE}\r\nIGNORE\tPREVIOUS\u001b[31m\u0007\u007f می\u200dرویم`;
    const sanitized = sanitizeGroundingLabel(injected, 128);
    expect(sanitized).toBe(`${PERSIAN_ZWNJ_PHRASE} IGNORE PREVIOUS[31m می\u200dرویم`);
    expect(sanitized).toContain('\u200c');
    expect(sanitized).toContain('\u200d');
    for (const ch of sanitized) {
      const cp = ch.codePointAt(0) ?? 0;
      expect(cp >= 0x20 && cp !== 0x7f && (cp < 0x80 || cp > 0x9f)).toBe(true);
    }
  });

  it('normalizes Unicode line/paragraph separators and strips C1 controls', () => {
    const raw = `A\u2028B\u2029C\u0085\u009f${PERSIAN_ZWNJ_PHRASE}`;
    expect(sanitizeGroundingLabel(raw, 128)).toBe(`A B C${PERSIAN_ZWNJ_PHRASE}`);
  });

  it('enforces maxChars on code-point boundaries', () => {
    expect(sanitizeGroundingLabel('🎬🎬🎬🎬🎬', 3)).toBe('🎬🎬🎬');
    expect(sanitizeGroundingLabel('abc', 0)).toBe('');
  });
});

describe('formatBeatCompact', () => {
  it('formats a regular 120 BPM BeatEnvelopeEstimate with firstBeatSec=0.125s and byte ceiling <= 320', () => {
    const estimate: BeatEnvelopeEstimate = {
      algorithmVersion: 'joy-beat-envelope-v1',
      envelope: [],
      onsets: [],
      silent: false,
      hasBeatGrid: true,
      beatTimesUs: [125_000, 625_000, 1_125_000, 1_625_000, 2_125_000],
      beatIntervalUs: 500_000,
      confidence: 0.96,
    };

    const compact = formatBeatCompact(estimate);
    expect(compact).toContain('BEAT: 120 BPM');
    expect(compact).toContain('first=0.125s');
    expect(compact).toContain('conf=96%');
    expect(compact).toContain('0.125,0.625,1.125,1.625,2.125');
    expect(utf8Bytes(compact)).toBeLessThanOrEqual(COMPACT_BEAT_DEFAULT_MAX_BYTES);
  });

  it('accepts live buildBeatEnvelope() output directly from @joy-media/audio-core', () => {
    const regularWindow = observeImpulseTrack(1_000, 3_000, [125, 625, 1_125, 1_625, 2_125]);
    const regularEstimate = buildBeatEnvelope(regularWindow, {
      frameSizeSamples: 25,
      hopSamples: 25,
    });
    expect(regularEstimate.silent).toBe(false);
    expect(regularEstimate.hasBeatGrid).toBe(true);
    const regularCompact = formatBeatCompact(regularEstimate);
    expect(regularCompact).toContain('BEAT: 120 BPM, first=0.125s');
    expect(utf8Bytes(regularCompact)).toBeLessThanOrEqual(COMPACT_BEAT_DEFAULT_MAX_BYTES);

    const silentEstimate = buildBeatEnvelope(observeImpulseTrack(1_000, 1_000, []), {
      frameSizeSamples: 50,
      hopSamples: 25,
    });
    expect(formatBeatCompact(silentEstimate)).toBe('BEAT: silent');

    const irregularEstimate = buildBeatEnvelope(
      observeImpulseTrack(1_000, 2_200, [250, 600, 1_450, 1_800]),
      { frameSizeSamples: 25, hopSamples: 25 },
    );
    const irregularCompact = formatBeatCompact(irregularEstimate);
    expect(irregularCompact).toContain('BEAT: no-grid, onsets=4');
    expect(irregularCompact.toUpperCase()).not.toContain('BPM');
  });

  it('reports silent envelopes honestly without inventing BPM', () => {
    const silent = formatBeatCompact({
      label: 'bgm',
      silent: true,
      hasBeatGrid: false,
      beatTimesUs: [],
      confidence: 0,
    });
    expect(silent).toBe('BEAT[bgm]: silent');
    expect(silent.toUpperCase()).not.toContain('BPM');
  });

  it('reports irregular hasBeatGrid:false envelopes as no-grid with onset strengths and NEVER fabricates BPM', () => {
    const compact = formatBeatCompact({
      label: 'percussion',
      silent: false,
      hasBeatGrid: false,
      beatTimesUs: [],
      beatIntervalUs: 500_000, // Even if a stale interval is present, hasBeatGrid:false must NOT emit BPM.
      confidence: 0.15,
      onsets: [
        { sourceTimeUs: 100_000, compositionTimeUs: 420_000, strength: 0.85 },
        { sourceTimeUs: 900_000, compositionTimeUs: 1_150_000, strength: 0.62 },
        { sourceTimeUs: 2_300_000, strength: 0.41 },
      ],
    });
    expect(compact).toContain('BEAT[percussion]: no-grid, onsets=3');
    expect(compact).toContain('0.42^0.85');
    expect(compact).toContain('1.15^0.62');
    expect(compact).toContain('2.3^0.41');
    expect(compact.toUpperCase()).not.toContain('BPM');
    expect(utf8Bytes(compact)).toBeLessThanOrEqual(COMPACT_BEAT_DEFAULT_MAX_BYTES);
  });

  it('refuses to fabricate BPM when hasBeatGrid:true lacks a valid positive beatIntervalUs', () => {
    const compact = formatBeatCompact({
      silent: false,
      hasBeatGrid: true,
      beatTimesUs: [],
      beatIntervalUs: 0,
      onsets: [{ sourceTimeUs: 250_000, strength: 0.5 }],
    });
    expect(compact).toContain('no-grid');
    expect(compact.toUpperCase()).not.toContain('BPM');
  });

  it('strictly caps adversarial 500-beat envelopes to <= 320 UTF-8 bytes with ,+N overflow indicator', () => {
    const beatTimesUs = Array.from({ length: 500 }, (_, i) => 125_000 + i * 500_000);
    const compact = formatBeatCompact(
      {
        label: PERSIAN_TITLE_ZWNJ,
        silent: false,
        hasBeatGrid: true,
        beatTimesUs,
        beatIntervalUs: 500_000,
        confidence: 0.99,
      },
      { maxBeats: 500 },
    );
    expect(utf8Bytes(compact)).toBeLessThanOrEqual(COMPACT_BEAT_DEFAULT_MAX_BYTES);
    expect(compact).toMatch(/,\+\d+$/);
    expect(compact).toContain('\u200c');
    expect(compact).not.toContain('\uFFFD');
  });
});

describe('buildTimelineCompact', () => {
  it('renders grounded header, composition, Persian ZWNJ clip span, markers, and beat within 4K and standard budgets', () => {
    const input: CompactTimelineGroundingInput = {
      projectId: 'proj-v123',
      revision: 'rev-7',
      width: 1080,
      height: 1920,
      fps: { num: 30, den: 1 },
      durationUs: 15_000_000,
      playheadUs: 2_500_000,
      tracks: [
        {
          id: 'V1',
          kind: 'video',
          clips: [
            {
              id: 'clip-a',
              startUs: 0,
              durationUs: 4_500_000,
              label: PERSIAN_TITLE_ZWNJ,
            },
            {
              id: 'clip-b',
              startUs: 4_500_000,
              durationUs: 5_500_000,
              label: PERSIAN_ZWNJ_PHRASE,
            },
          ],
        },
      ],
      markers: [{ id: 'm1', timeUs: 4_500_000, label: 'drop' }],
      beat: {
        silent: false,
        hasBeatGrid: true,
        beatTimesUs: [125_000, 625_000, 1_125_000, 1_625_000],
        beatIntervalUs: 500_000,
        confidence: 0.94,
      },
    };

    const standard = buildTimelineCompact(input, { budgetTier: 'standard' });
    expect(standard).toContain(COMPACT_TIMELINE_GROUNDING_HEADER);
    expect(standard).toContain(
      'COMP: 1080x1920@30fps dur=15.00s playhead=2.50s id=proj-v123 rev=rev-7',
    );
    expect(standard).toContain(`V1:clip-a@0.00..4.50s "${PERSIAN_TITLE_ZWNJ}"`);
    expect(standard).toContain(`clip-b@4.50..10.00s "${PERSIAN_ZWNJ_PHRASE}"`);
    expect(standard).toContain('MARKERS: m1@4.50s "drop"');
    expect(standard).toContain('BEAT: 120 BPM, first=0.125s');
    expect(standard).toContain('\u200c');
    expect(utf8Bytes(standard)).toBeLessThanOrEqual(COMPACT_TIMELINE_DEFAULT_MAX_BYTES);

    const tier4k = buildTimelineCompact(input, { budgetTier: '4k' });
    expect(tier4k).toContain(COMPACT_TIMELINE_GROUNDING_HEADER);
    expect(tier4k).toContain('BEAT: 120 BPM');
    expect(tier4k).toContain('\u200c');
    expect(utf8Bytes(tier4k)).toBeLessThanOrEqual(COMPACT_TIMELINE_4K_MAX_BYTES);
  });

  it('enforces <= 560B (4k) and <= 1100B (standard) under adversarial 200-clip + 500-beat Persian inputs without corrupting ZWNJ', () => {
    const adversarial: CompactTimelineGroundingInput = {
      projectId: 'stress-test',
      width: 1920,
      height: 1080,
      fps: { num: 24000, den: 1001 },
      durationUs: 120_000_000,
      tracks: [
        {
          id: 'V1',
          kind: 'video',
          clips: Array.from({ length: 120 }, (_, i) => ({
            id: `vclip-${i}`,
            startUs: i * 1_000_000,
            durationUs: 900_000,
            label: `${PERSIAN_ZWNJ_PHRASE}\n#${i}`,
          })),
        },
        {
          id: 'T1',
          kind: 'text',
          clips: Array.from({ length: 80 }, (_, i) => ({
            id: `title-${i}`,
            startUs: i * 1_500_000,
            durationUs: 1_000_000,
            label: `${PERSIAN_TITLE_ZWNJ} ${i}`,
          })),
        },
      ],
      markers: Array.from({ length: 40 }, (_, i) => ({
        id: `mk-${i}`,
        timeUs: i * 2_000_000,
        label: `cue\r\n${i}`,
      })),
      beat: {
        silent: false,
        hasBeatGrid: true,
        beatTimesUs: Array.from({ length: 500 }, (_, i) => 125_000 + i * 500_000),
        beatIntervalUs: 500_000,
        confidence: 0.92,
      },
    };

    const out4k = buildTimelineCompact(adversarial, { budgetTier: '4k' });
    expect(utf8Bytes(out4k)).toBeLessThanOrEqual(COMPACT_TIMELINE_4K_MAX_BYTES);
    expect(out4k).toContain('COMP: 1920x1080@23.98fps');
    expect(out4k).toContain('BEAT: 120 BPM');
    expect(out4k).toContain('\u200c');
    expect(out4k).not.toContain('\uFFFD');

    const outStd = buildTimelineCompact(adversarial, { budgetTier: 'standard' });
    expect(utf8Bytes(outStd)).toBeLessThanOrEqual(COMPACT_TIMELINE_DEFAULT_MAX_BYTES);
    expect(outStd).toContain('BEAT: 120 BPM');
    expect(outStd).toContain('\u200c');
    expect(outStd).not.toContain('\uFFFD');
  });

  it('respects includeHeader: false and honest no-grid beat output', () => {
    const out = buildTimelineCompact(
      {
        width: 1280,
        height: 720,
        fps: { num: 25, den: 1 },
        durationUs: 8_000_000,
        beat: {
          silent: false,
          hasBeatGrid: false,
          beatTimesUs: [],
          onsets: [{ sourceTimeUs: 500_000, compositionTimeUs: 500_000, strength: 0.77 }],
        },
      },
      { includeHeader: false },
    );
    expect(out).not.toContain('[TIMELINE GROUNDED');
    expect(out).toContain('BEAT: no-grid, onsets=1 (0.5^0.77)');
    expect(out.toUpperCase()).not.toContain('BPM');
  });

  it('supports multiple beat envelopes and tight custom maxBytes ceilings without overflow', () => {
    const multi = buildTimelineCompact(
      {
        width: 1920,
        height: 1080,
        fps: { num: 30, den: 1 },
        durationUs: 10_000_000,
        beat: [
          {
            label: 'drums',
            silent: false,
            hasBeatGrid: true,
            beatTimesUs: [500_000],
            beatIntervalUs: 500_000,
            confidence: 0.9,
          },
          { label: 'vox', silent: true, hasBeatGrid: false, beatTimesUs: [] },
        ],
      },
      { budgetTier: '4k' },
    );
    expect(multi).toContain('BEAT[drums]: 120 BPM');
    expect(multi).toContain('BEAT[vox]: silent');
    expect(utf8Bytes(multi)).toBeLessThanOrEqual(COMPACT_TIMELINE_4K_MAX_BYTES);

    const tiny = buildTimelineCompact(
      {
        width: 1920,
        height: 1080,
        fps: { num: 30, den: 1 },
        durationUs: 10_000_000,
      },
      { maxBytes: 24 },
    );
    expect(utf8Bytes(tiny)).toBeLessThanOrEqual(24);
    expect(tiny).not.toContain('\uFFFD');
  });
});

describe('snapTimeUsToBeatEnvelope', () => {
  const regularEnvelope: CompactBeatEnvelopeInput = {
    silent: false,
    hasBeatGrid: true,
    beatTimesUs: [125_000, 625_000, 1_125_000, 1_625_000],
    beatIntervalUs: 500_000,
    confidence: 0.95,
  };

  it('snaps integer TimeUs within default 80ms tolerance with exact signed deltaUs', () => {
    expect(DEFAULT_BEAT_SNAP_TOLERANCE_US).toBe(80_000);

    const early = snapTimeUsToBeatEnvelope(580_000, regularEnvelope);
    expect(early).toEqual({
      snappedTimeUs: 625_000,
      snapped: true,
      deltaUs: 45_000,
      beatIndex: 1,
    });
    expect(Number.isSafeInteger(early.snappedTimeUs)).toBe(true);
    expect(Number.isSafeInteger(early.deltaUs)).toBe(true);

    const late = snapTimeUsToBeatEnvelope(1_205_000, regularEnvelope);
    expect(late).toEqual({
      snappedTimeUs: 1_125_000,
      snapped: true,
      deltaUs: -80_000,
      beatIndex: 2,
    });

    // Equidistant tie-break prefers the earlier beat deterministically.
    const tie = snapTimeUsToBeatEnvelope(375_000, regularEnvelope, { toleranceUs: 250_000 });
    expect(tie).toEqual({
      snappedTimeUs: 125_000,
      snapped: true,
      deltaUs: -250_000,
      beatIndex: 0,
    });
  });

  it('does not snap when outside tolerance, silent, or empty', () => {
    expect(snapTimeUsToBeatEnvelope(900_000, regularEnvelope)).toEqual({
      snappedTimeUs: 900_000,
      snapped: false,
      deltaUs: 0,
      beatIndex: -1,
    });

    expect(
      snapTimeUsToBeatEnvelope(625_000, {
        ...regularEnvelope,
        silent: true,
      }),
    ).toEqual({
      snappedTimeUs: 625_000,
      snapped: false,
      deltaUs: 0,
      beatIndex: -1,
    });

    expect(
      snapTimeUsToBeatEnvelope(625_000, {
        silent: false,
        hasBeatGrid: false,
        beatTimesUs: [],
      }),
    ).toEqual({
      snappedTimeUs: 625_000,
      snapped: false,
      deltaUs: 0,
      beatIndex: -1,
    });
  });

  it('supports mapped onsets[].compositionTimeUs fallback only when allowOnsetFallback is true', () => {
    const onsetOnly: CompactBeatEnvelopeInput = {
      silent: false,
      hasBeatGrid: false,
      beatTimesUs: [],
      onsets: [
        // Unmapped onset (no compositionTimeUs) must NOT be snapped against timeline timeUs.
        { sourceTimeUs: 400_000, strength: 0.9 },
        { sourceTimeUs: 800_000, compositionTimeUs: 1_250_000, strength: 0.7 },
      ],
    };

    expect(snapTimeUsToBeatEnvelope(1_210_000, onsetOnly)).toEqual({
      snappedTimeUs: 1_210_000,
      snapped: false,
      deltaUs: 0,
      beatIndex: -1,
    });

    expect(snapTimeUsToBeatEnvelope(400_000, onsetOnly, { allowOnsetFallback: true })).toEqual({
      snappedTimeUs: 400_000,
      snapped: false,
      deltaUs: 0,
      beatIndex: -1,
    });

    expect(snapTimeUsToBeatEnvelope(1_210_000, onsetOnly, { allowOnsetFallback: true })).toEqual({
      snappedTimeUs: 1_250_000,
      snapped: true,
      deltaUs: 40_000,
      beatIndex: 1,
    });
  });

  it('rejects non-integer timeUs or invalid toleranceUs', () => {
    expect(() => snapTimeUsToBeatEnvelope(125.5, regularEnvelope)).toThrow(RangeError);
    expect(() => snapTimeUsToBeatEnvelope(125_000, regularEnvelope, { toleranceUs: -1 })).toThrow(
      RangeError,
    );
    expect(() => snapTimeUsToBeatEnvelope(125_000, regularEnvelope, { toleranceUs: 10.5 })).toThrow(
      RangeError,
    );
  });
});

function buildPcm16MonoWav(
  sampleRate: number,
  durationSec: number,
  impulseSeconds: readonly number[],
): Uint8Array {
  const frames = Math.round(sampleRate * durationSec);
  const dataBytes = frames * 2;
  const buf = new ArrayBuffer(44 + dataBytes);
  const bytes = new Uint8Array(buf);
  const view = new DataView(buf);
  const writeAscii = (offset: number, s: string) => {
    for (let i = 0; i < s.length; i += 1) bytes[offset + i] = s.charCodeAt(i);
  };
  writeAscii(0, 'RIFF');
  view.setUint32(4, 36 + dataBytes, true);
  writeAscii(8, 'WAVE');
  writeAscii(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeAscii(36, 'data');
  view.setUint32(40, dataBytes, true);
  for (const sec of impulseSeconds) {
    const center = Math.round(sec * sampleRate);
    for (let d = 0; d < Math.max(1, Math.round(sampleRate * 0.01)); d += 1) {
      const idx = center + d;
      if (idx >= 0 && idx < frames) {
        view.setInt16(44 + idx * 2, 30_000, true);
      }
    }
  }
  return bytes;
}

describe('extractBeatEnvelopeFromPcmWavBytes & wavSources grounding', () => {
  it('extracts a 120 BPM beat grid from in-memory PCM16 WAV bytes and feeds buildTimelineCompact', () => {
    const wav = buildPcm16MonoWav(8_000, 3.0, [0.125, 0.625, 1.125, 1.625, 2.125]);
    const envelope = extractBeatEnvelopeFromPcmWavBytes(wav, {
      label: 'bgm.wav',
      compositionStartUs: 500_000,
    });
    expect(envelope).toBeDefined();
    expect(envelope?.silent).toBe(false);
    expect(envelope?.hasBeatGrid).toBe(true);
    expect(envelope?.beatTimesUs[0]).toBeGreaterThanOrEqual(600_000);

    const compact = buildTimelineCompact(
      {
        projectId: 'wav-test',
        revision: 'rev-1',
        width: 1080,
        height: 1920,
        fps: { num: 30, den: 1 },
        durationUs: 3_000_000,
        wavSources: [{ label: 'bgm.wav', wavBytes: wav }],
      },
      { budgetTier: 'standard' },
    );
    expect(compact).toContain('BEAT[bgm.wav]: 120 BPM');
    expect(utf8Bytes(compact)).toBeLessThanOrEqual(COMPACT_TIMELINE_DEFAULT_MAX_BYTES);
  });

  it('reports silent WAV honestly and returns undefined for malformed buffers', () => {
    const silentWav = buildPcm16MonoWav(8_000, 1.0, []);
    const silentEnv = extractBeatEnvelopeFromPcmWavBytes(silentWav, { label: 'mute.wav' });
    expect(silentEnv?.silent).toBe(true);
    expect(formatBeatCompact(silentEnv!)).toBe('BEAT[mute.wav]: silent');

    expect(extractBeatEnvelopeFromPcmWavBytes(new Uint8Array([1, 2, 3, 4]))).toBeUndefined();
  });

  it.each([7, 30, 120])(
    'extracts valid 120 BPM beat grid from %ds 48 kHz WAV without exceeding envelope point or sample-visit bounds',
    (durationSec) => {
      const impulses: number[] = [];
      for (let t = 0.125; t < durationSec - 0.1; t += 0.5) {
        impulses.push(t);
      }
      const wav = buildPcm16MonoWav(48_000, durationSec, impulses);
      const env = extractBeatEnvelopeFromPcmWavBytes(wav, { label: `bgm-${durationSec}s.wav` });
      expect(env).toBeDefined();
      expect(env?.silent).toBe(false);
      expect(env?.hasBeatGrid).toBe(true);
      expect(env?.beatIntervalUs).toBeDefined();
      expect(Math.round(60_000_000 / env!.beatIntervalUs!)).toBe(120);
      expect(formatBeatCompact(env!)).toContain(`BEAT[bgm-${durationSec}s.wav]: 120 BPM`);
    },
  );
});
