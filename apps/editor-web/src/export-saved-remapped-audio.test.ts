import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { afterEach, expect, it, vi } from 'vitest';
import { AudioSampleSink } from 'mediabunny';
import {
  createSpeedCurvePlacement,
  resolveSpeedCurveEdit,
  type VideoClip,
} from '@joy-media/project-schema';
import * as decoder from './export-audio-window.js';
import { silentExportAudioChannels } from './export-audio.js';
import {
  prepareSavedRemappedAudio,
  prepareWorkerSavedRemappedAudio,
} from './export-saved-remapped-audio.js';
import type { ExportMediaSource } from './project-media-resolver.js';

const rate = 8000;
function wav(seconds = 1, sampleAt = (frame: number) => frame * 2): Blob {
  const frames = seconds * rate;
  const pcmBytes = frames * 2;
  const bytes = new ArrayBuffer(44 + pcmBytes);
  const view = new DataView(bytes);
  const text = (at: number, value: string) =>
    [...value].forEach((c, i) => view.setUint8(at + i, c.charCodeAt(0)));
  text(0, 'RIFF');
  view.setUint32(4, 36 + pcmBytes, true);
  text(8, 'WAVE');
  text(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, rate, true);
  view.setUint32(28, rate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  text(36, 'data');
  view.setUint32(40, pcmBytes, true);
  for (let frame = 0; frame < frames; frame++) view.setInt16(44 + frame * 2, sampleAt(frame), true);
  return new Blob([bytes], { type: 'audio/wav' });
}
const clip: VideoClip = {
  id: 'clip',
  kind: 'video',
  assetId: 'original',
  startUs: 0,
  sourceInUs: 0,
  durationUs: 500_000,
  timeRemap: {
    version: 2,
    direction: 'reverse',
    keyframes: [
      { timeUs: 0, sourceTimeUs: 750_000, interpolation: 'linear' },
      { timeUs: 250_000, sourceTimeUs: 500_000, interpolation: 'hold' },
      { timeUs: 500_000, sourceTimeUs: 250_000, interpolation: 'linear' },
    ],
  },
};
const source: ExportMediaSource = {
  url: 'https://fixture.invalid/original',
  mimeType: 'audio/wav',
  source: 'desktop',
  provenance: 'project-folder-original',
  savedRevision: 'rev',
};
function options() {
  return {
    clip,
    source,
    revision: 'rev',
    replacementAssetId: undefined,
    outputSampleRate: rate,
    signal: new AbortController().signal,
    assertCurrent: vi.fn(async () => {}),
  };
}
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('runs the actual caller through WAV decode and reverse/hold PCM rendering', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(wav())),
  );
  const input = options();
  const output = await prepareSavedRemappedAudio(input);
  expect(input.assertCurrent).toHaveBeenCalledTimes(2);
  expect(output[0]).toHaveLength(4000);
  expect(output[0]![0]).toBeCloseTo(12000 / 32768);
  expect(output[0]![2000]).toBeCloseTo(8000 / 32768);
  expect(output[0]![3999]).toBeCloseTo(8000 / 32768);
});

it('decodes only the requested window at 88 seconds in a real 90-second WAV', async () => {
  const firstFrame = 88 * rate;
  const endFrame = firstFrame + rate / 2;
  const original = wav(90, (frame) =>
    frame >= firstFrame && frame < endFrame ? 8192 + (frame - firstFrame) * 2 : 0,
  );
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(original)),
  );
  const readSamples = vi.spyOn(AudioSampleSink.prototype, 'samples');
  const sourceFrameRate = { num: 30, den: 1 };
  const placement = createSpeedCurvePlacement(
    {
      version: 1,
      preservePitch: false,
      points: [
        { at: 0, speed: 1, easing: 'linear' },
        { at: 1, speed: 1, easing: 'linear' },
      ],
    },
    { startUs: 88_000_000, endUs: 88_500_000, mediaDurationUs: 90_000_000, direction: 'forward' },
    500_000,
  );
  const compiled = resolveSpeedCurveEdit(placement, { sourceFrameRate, audioSampleRate: rate });
  if (!compiled.ok) throw new Error(compiled.reason);
  const output = await prepareSavedRemappedAudio({
    ...options(),
    clip: {
      ...clip,
      sourceInUs: compiled.remap.keyframes[0]!.sourceTimeUs,
      timeRemap: compiled.remap,
      speedCurve: {
        version: 1,
        placement: compiled.placement,
        effectiveSpeedScale: compiled.effectiveSpeedScale,
        pitchMode: 'follow-rate',
        assetId: clip.assetId,
        kind: 'video',
        sha256: 'a'.repeat(64),
        bytes: original.size,
        sourceFrameRate,
        audioSampleRate: rate,
      },
    },
  });
  expect(readSamples).toHaveBeenCalledOnce();
  expect(readSamples).toHaveBeenCalledWith(88, 88.5);
  expect(output[0]).toHaveLength(4_000);
  expect(output[0]![0]).toBe(8192 / 32768);
  expect(output[0]![2_000]).toBe(12192 / 32768);
  expect(output[0]![3_999]).toBe(16190 / 32768);
});

it('rejects a real EOF shortage and an explicitly reported decoded gap', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(wav())),
  );
  const input = options();
  const beyond: VideoClip = {
    ...clip,
    timeRemap: {
      ...clip.timeRemap!,
      keyframes: [{ timeUs: 0, sourceTimeUs: 1_100_000, interpolation: 'hold' }],
    },
  };
  await expect(prepareSavedRemappedAudio({ ...input, clip: beyond })).rejects.toThrow(/coverage/i);
  vi.spyOn(decoder, 'openStrictExportAudioWindowSession').mockResolvedValue({
    status: 'ready',
    sampleRate: rate,
    dispose: vi.fn(),
    read: async () => ({
      status: 'incomplete',
      sampleRate: rate,
      firstSample: 0,
      channels: [new Float32Array(1)],
      missing: [{ startSample: 0, endSample: 1, reason: 'gap' }],
    }),
  });
  await expect(prepareSavedRemappedAudio(input)).rejects.toThrow(/coverage/i);
});

it('rejects unverified or replacement sources, stale revisions and cancellation', async () => {
  const fetcher = vi.fn(async () => new Response(wav()));
  vi.stubGlobal('fetch', fetcher);
  const input = options();
  await expect(
    prepareSavedRemappedAudio({ ...input, source: { ...source, provenance: 'legacy-unverified' } }),
  ).rejects.toThrow(/saved folder/i);
  await expect(
    prepareSavedRemappedAudio({ ...input, replacementAssetId: 'other' }),
  ).rejects.toThrow(/replacement/i);
  await expect(prepareSavedRemappedAudio({ ...input, revision: 'stale' })).rejects.toThrow(
    /saved folder/i,
  );
  expect(fetcher).not.toHaveBeenCalled();
  const stale = options();
  stale.assertCurrent.mockRejectedValueOnce(new Error('stale'));
  await expect(prepareSavedRemappedAudio(stale)).rejects.toThrow(/stale/i);
  const late = options();
  late.assertCurrent.mockResolvedValueOnce().mockRejectedValueOnce(new Error('stale'));
  await expect(prepareSavedRemappedAudio(late)).rejects.toThrow(/stale/i);
  const controller = new AbortController();
  controller.abort();
  await expect(
    prepareSavedRemappedAudio({ ...input, signal: controller.signal }),
  ).rejects.toThrow();
});

it('observes cancellation after decoding while rendering cooperatively', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(wav())),
  );
  const controller = new AbortController();
  const input = options();
  const originalDecode = decoder.openStrictExportAudioWindowSession;
  const decode = vi.spyOn(decoder, 'openStrictExportAudioWindowSession');
  decode.mockImplementation(async (args) => {
    const result = await originalDecode(args);
    if (result.status !== 'ready') return result;
    return {
      ...result,
      read: async (window) => {
        const decoded = await result.read(window);
        queueMicrotask(() => controller.abort());
        return decoded;
      },
    };
  });
  await expect(
    prepareSavedRemappedAudio({ ...input, signal: controller.signal }),
  ).rejects.toThrow();
  expect(input.assertCurrent).toHaveBeenCalledTimes(1);
});

it('returns standard silence only for authored video whose verified original has no audio stream', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(wav())),
  );
  vi.spyOn(decoder, 'openStrictExportAudioWindowSession').mockResolvedValue({ status: 'no-audio' });
  const placement = createSpeedCurvePlacement(
    {
      version: 1,
      preservePitch: true,
      points: [
        { at: 0, speed: 1, easing: 'hold' },
        { at: 1, speed: 1, easing: 'hold' },
      ],
    },
    { startUs: 0, endUs: 500_000, mediaDurationUs: 500_000, direction: 'forward' },
    500_000,
  );
  const compiled = resolveSpeedCurveEdit(placement, { sourceFrameRate: { num: 30, den: 1 } });
  if (!compiled.ok) throw new Error(compiled.reason);
  const authored: VideoClip = {
    ...clip,
    sourceInUs: compiled.remap.keyframes[0]!.sourceTimeUs,
    timeRemap: compiled.remap,
    speedCurve: {
      version: 1,
      placement,
      effectiveSpeedScale: compiled.effectiveSpeedScale,
      pitchMode: 'preserve',
      assetId: clip.assetId,
      kind: 'video',
      sha256: 'a'.repeat(64),
      bytes: 42,
      sourceFrameRate: { num: 30, den: 1 },
    },
  };
  const input = options();
  const output = await prepareSavedRemappedAudio({ ...input, clip: authored });
  expect(input.assertCurrent).toHaveBeenCalledTimes(2);
  expect(output).toEqual(silentExportAudioChannels(authored, rate));
  expect(output).toHaveLength(1);
  expect(output[0]).toHaveLength(4_000);
  expect(output[0]!.every((sample) => sample === 0)).toBe(true);
  await expect(prepareSavedRemappedAudio({ ...options(), clip })).rejects.toThrow(/coverage/i);
  await expect(
    prepareSavedRemappedAudio({
      ...options(),
      clip: { ...authored, speedCurve: { ...authored.speedCurve!, kind: 'audio' } },
    }),
  ).rejects.toThrow(/coverage/i);
  const stale = options();
  stale.assertCurrent.mockResolvedValueOnce().mockRejectedValueOnce(new Error('stale after probe'));
  await expect(prepareSavedRemappedAudio({ ...stale, clip: authored })).rejects.toThrow(
    /stale after probe/i,
  );
  vi.mocked(decoder.openStrictExportAudioWindowSession).mockRejectedValueOnce(
    new Error('demux failed'),
  );
  await expect(prepareSavedRemappedAudio({ ...options(), clip: authored })).rejects.toThrow(
    /demux failed/i,
  );
});

it('omits oversized silence only after probing a real video-only original and rechecking its revision', async () => {
  const bytes = await readFile(
    new URL(
      '../../../packages/test-fixtures/live-director-generated/long-sequence.mp4',
      import.meta.url,
    ),
  );
  const video = new Blob([new Uint8Array(bytes)], { type: 'video/mp4' });
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(video)),
  );
  const sourceFrameRate = { num: 30, den: 1 };
  const placement = createSpeedCurvePlacement(
    {
      version: 1,
      preservePitch: false,
      points: [
        { at: 0, speed: 1, easing: 'hold' },
        { at: 1, speed: 1, easing: 'hold' },
      ],
    },
    { startUs: 0, endUs: 12_000_000, mediaDurationUs: 12_000_000, direction: 'forward' },
    60_000_000,
  );
  const compiled = resolveSpeedCurveEdit(placement, { sourceFrameRate });
  if (!compiled.ok) throw new Error(compiled.reason);
  const legacy: VideoClip = {
    ...clip,
    durationUs: placement.durationUs,
    sourceInUs: compiled.remap.keyframes[0]!.sourceTimeUs,
    timeRemap: compiled.remap,
  };
  const authored: VideoClip = {
    ...legacy,
    speedCurve: {
      version: 1,
      placement: compiled.placement,
      effectiveSpeedScale: compiled.effectiveSpeedScale,
      pitchMode: 'follow-rate',
      assetId: clip.assetId,
      kind: 'video',
      sha256: createHash('sha256').update(bytes).digest('hex'),
      bytes: bytes.length,
      sourceFrameRate,
    },
  };
  const input = {
    ...options(),
    clip: authored,
    outputSampleRate: 48_000,
    source: { ...source, mimeType: 'video/mp4' },
  };
  expect(await prepareSavedRemappedAudio(input)).toEqual([new Float32Array(0)]);
  expect(input.assertCurrent).toHaveBeenCalledTimes(2);
  await expect(prepareSavedRemappedAudio({ ...input, clip: legacy })).rejects.toThrow(/coverage/i);
  const revoked = vi.fn(async () => {});
  revoked.mockResolvedValueOnce().mockRejectedValueOnce(new Error('stale after video probe'));
  await expect(prepareSavedRemappedAudio({ ...input, assertCurrent: revoked })).rejects.toThrow(
    /stale after video probe/i,
  );
});

it('refuses oversized output for a real audio track and disposes it without reading PCM', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(wav())),
  );
  const open = decoder.openStrictExportAudioWindowSession;
  const read = vi.fn();
  const dispose = vi.fn();
  vi.spyOn(decoder, 'openStrictExportAudioWindowSession').mockImplementation(async (args) => {
    const result = await open(args);
    if (result.status !== 'ready') throw new Error('Expected the WAV audio track');
    return {
      ...result,
      read,
      dispose: () => {
        dispose();
        result.dispose();
      },
    };
  });
  await expect(
    prepareSavedRemappedAudio({
      ...options(),
      clip: { ...clip, durationUs: 30_000_000 },
      outputSampleRate: 48_000,
    }),
  ).rejects.toThrow(/output is too long/i);
  expect(read).not.toHaveBeenCalled();
  expect(dispose).toHaveBeenCalledOnce();
});

it('validates muted and empty ranges without requesting or decoding bytes', async () => {
  const fetch = vi.fn();
  vi.stubGlobal('fetch', fetch);
  const input = options();
  const muted = await prepareSavedRemappedAudio({ ...input, muted: true });
  expect(muted[0]).toHaveLength(0);
  const empty = await prepareSavedRemappedAudio({
    ...input,
    selection: { rootRange: { startUs: 1, endUs: 2 } },
  });
  expect(empty[0]).toHaveLength(0);
  expect(input.assertCurrent).toHaveBeenCalledTimes(2);
  await expect(
    prepareSavedRemappedAudio({
      ...input,
      muted: true,
      replacementAssetId: 'replacement',
    }),
  ).rejects.toThrow(/without replacement/);
  expect(fetch).not.toHaveBeenCalled();
});

it('decodes an unaligned marked range at exactly the full-render phase', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(wav())),
  );
  const input = { ...options(), clip: { ...clip, startUs: 43 } };
  const full = await prepareSavedRemappedAudio(input);
  const part = await prepareSavedRemappedAudio({
    ...input,
    selection: { rootRange: { startUs: 501, endUs: 250_126 } },
  });
  expect(part[0]).toEqual(full[0]!.slice(4, 2001));
});

function fastLongSource() {
  const sampleAt = (frame: number) => ((frame % 1024) - 512) * 32;
  const original = wav(161, sampleAt);
  const fast: VideoClip = {
    ...clip,
    durationUs: 2_000_000,
    sourceInUs: 0,
    timeRemap: {
      version: 2,
      direction: 'forward',
      keyframes: [
        { timeUs: 0, sourceTimeUs: 0, interpolation: 'linear' },
        { timeUs: 2_000_000, sourceTimeUs: 160_000_000, interpolation: 'linear' },
      ],
    },
  };
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(original)),
  );
  return { fast, sampleAt };
}

it('reads a short fast output from over one million source frames in bounded continuous windows', async () => {
  const { fast, sampleAt } = fastLongSource();
  const open = decoder.openStrictExportAudioWindowSession;
  const windows: Array<{ startSample: number; endSample: number }> = [];
  const dispose = vi.fn();
  vi.spyOn(decoder, 'openStrictExportAudioWindowSession').mockImplementation(async (args) => {
    const session = await open(args);
    if (session.status !== 'ready') throw new Error('Expected WAV audio');
    return {
      ...session,
      read: async (window) => {
        windows.push(window);
        return session.read(window);
      },
      dispose: () => {
        dispose();
        session.dispose();
      },
    };
  });
  const output = await prepareSavedRemappedAudio({ ...options(), clip: fast });
  expect(output[0]).toHaveLength(2 * rate);
  expect(windows.length).toBeGreaterThan(1);
  expect(windows.at(-1)!.endSample - windows[0]!.startSample).toBeGreaterThan(1_000_000);
  for (const window of windows) {
    expect(window.endSample - window.startSample).toBeLessThanOrEqual(65_536);
  }
  // Check every output frame, including both sides of each decode boundary.
  for (let frame = 0; frame < 2 * rate; frame++) {
    expect(output[0]![frame]).toBe(sampleAt(frame * 80) / 32768);
  }
  expect(dispose).toHaveBeenCalledOnce();
});

it('cancels during a bounded source read and disposes the real audio session', async () => {
  const { fast } = fastLongSource();
  const controller = new AbortController();
  const open = decoder.openStrictExportAudioWindowSession;
  const read = vi.fn();
  const dispose = vi.fn();
  vi.spyOn(decoder, 'openStrictExportAudioWindowSession').mockImplementation(async (args) => {
    const session = await open(args);
    if (session.status !== 'ready') throw new Error('Expected WAV audio');
    return {
      ...session,
      read: (window) => {
        read(window);
        const pending = session.read(window);
        queueMicrotask(() => controller.abort());
        return pending;
      },
      dispose: () => {
        dispose();
        session.dispose();
      },
    };
  });
  await expect(
    prepareSavedRemappedAudio({ ...options(), clip: fast, signal: controller.signal }),
  ).rejects.toThrow();
  expect(read).toHaveBeenCalledOnce();
  expect(dispose).toHaveBeenCalledOnce();
});

it('qualifies verified replacement and detached bindings while failing closed on proxy, weaker browser paths, unverified hashes, and no-audio fake silence (4C.3-08)', async () => {
  const fetcher = vi.fn(async () => new Response(wav()));
  vi.stubGlobal('fetch', fetcher);
  const input = options();

  // Refused classes fail closed before touching fetch (no weaker path, no substitution).
  await expect(prepareSavedRemappedAudio({ ...input, isProxy: true })).rejects.toThrow(
    /BINDING_CLASS_UNSUPPORTED/i,
  );
  await expect(
    prepareSavedRemappedAudio({ ...input, source: { ...source, source: 'opfs' } }),
  ).rejects.toThrow(/BINDING_CLASS_UNSUPPORTED/i);
  await expect(
    prepareSavedRemappedAudio({ ...input, hashAndBytesVerified: false }),
  ).rejects.toThrow(/UNVERIFIED_IDENTITY/i);
  await expect(
    prepareSavedRemappedAudio({ ...input, isDetached: true, detachedProvenanceVerified: false }),
  ).rejects.toThrow(/DETACHED_PROVENANCE_UNVERIFIED/i);
  await expect(prepareSavedRemappedAudio({ ...input, revision: '   ' })).rejects.toThrow(
    /STALE_REVISION/i,
  );
  expect(fetcher).not.toHaveBeenCalled();

  // Qualified replacement and verified detached bindings decode exact PCM through the same saved-original path.
  const replacementOut = await prepareSavedRemappedAudio({
    ...input,
    replacementAssetId: 'replacement-original',
    allowQualifiedReplacement: true,
  });
  expect(replacementOut[0]).toHaveLength(4000);
  expect(replacementOut[0]![0]).toBeCloseTo(12000 / 32768);

  const detachedOut = await prepareSavedRemappedAudio({
    ...input,
    isDetached: true,
    detachedProvenanceVerified: true,
  });
  expect(detachedOut[0]).toEqual(replacementOut[0]);

  // Even with a video speedCurve, replacement or detached audio with no-audio MUST NOT fake silence.
  vi.spyOn(decoder, 'openStrictExportAudioWindowSession').mockResolvedValue({ status: 'no-audio' });
  const videoCurveClip: VideoClip = {
    ...clip,
    speedCurve: {
      version: 1,
      placement: createSpeedCurvePlacement(
        {
          version: 1,
          preservePitch: true,
          points: [
            { at: 0, speed: 1, easing: 'hold' },
            { at: 1, speed: 1, easing: 'hold' },
          ],
        },
        { startUs: 0, endUs: 500_000, mediaDurationUs: 500_000, direction: 'forward' },
        500_000,
      ),
      effectiveSpeedScale: 1,
      pitchMode: 'preserve',
      assetId: clip.assetId,
      kind: 'video',
      sha256: 'a'.repeat(64),
      bytes: 42,
      sourceFrameRate: { num: 30, den: 1 },
    },
  };
  await expect(
    prepareSavedRemappedAudio({
      ...input,
      clip: videoCurveClip,
      replacementAssetId: 'replacement-original',
      allowQualifiedReplacement: true,
    }),
  ).rejects.toThrow(/coverage/i);
  await expect(
    prepareSavedRemappedAudio({
      ...input,
      clip: videoCurveClip,
      isDetached: true,
      detachedProvenanceVerified: true,
    }),
  ).rejects.toThrow(/coverage/i);

  // Worker path also enforces binding policy before invoking loadVerifiedOriginal.
  const loadVerifiedOriginal = vi.fn(async () => wav());
  await expect(
    prepareWorkerSavedRemappedAudio({
      clip,
      outputSampleRate: rate,
      signal: new AbortController().signal,
      expectedBytes: 1,
      loadVerifiedOriginal,
      binding: {
        bindingClass: 'proxy',
        savedRevision: 'rev',
        expectedRevision: 'rev',
        hashAndBytesVerified: true,
      },
    }),
  ).rejects.toThrow(/BINDING_CLASS_UNSUPPORTED/i);
  expect(loadVerifiedOriginal).not.toHaveBeenCalled();
});
