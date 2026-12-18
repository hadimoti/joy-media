import { ALL_FORMATS, AudioSampleSink, BlobSource, EncodedPacketSink, Input } from 'mediabunny';
import { MAX_SPEED_CURVE_ORIGINAL_DURATION_US } from '@joy-media/project-schema';
import { abortable, abortIfCancelled } from './export-seek-target.js';

const MAX_ORIGINAL_SECONDS = MAX_SPEED_CURVE_ORIGINAL_DURATION_US / 1_000_000;
const MAX_VIDEO_PACKETS = 10_000;

/** Probe all video packet times on a bounded original; never substitute an average frame rate. */
export async function probeSpeedSourceClocks(
  blob: Blob,
  signal: AbortSignal,
): Promise<{ sourceFrameRate: { num: number; den: number }; audioSampleRate?: number }> {
  const { clocks } = await probe(blob, signal, false);
  return clocks;
}

/** Compare complete bounded media clocks. Nominal frame rate alone is not source compatibility. */
export async function assertEquivalentSpeedSourceTiming(
  original: Blob,
  replacement: Blob,
  expected: {
    readonly sourceFrameRate?: { readonly num: number; readonly den: number };
    readonly audioSampleRate?: number;
  },
  signal: AbortSignal,
  expectedDurationUs?: number,
): Promise<void> {
  const old = await probe(original, signal, true);
  const next = await probe(replacement, signal, true);
  if (
    expected.sourceFrameRate === undefined ||
    old.clocks.sourceFrameRate.num * expected.sourceFrameRate.den !==
      expected.sourceFrameRate.num * old.clocks.sourceFrameRate.den ||
    old.clocks.audioSampleRate !== expected.audioSampleRate ||
    (expectedDurationUs !== undefined &&
      Math.round(old.duration! * 1_000_000) !== expectedDurationUs) ||
    JSON.stringify(old) !== JSON.stringify(next)
  )
    throw new Error('The replacement does not have the same verified source timing.');
}

async function probe(blob: Blob, signal: AbortSignal, compare: boolean) {
  abortIfCancelled(signal);
  const input = new Input({ formats: ALL_FORMATS, source: new BlobSource(blob) });
  try {
    const video = await abortable(input.getPrimaryVideoTrack(), signal);
    if (video === null || !(await abortable(video.canDecode(), signal)))
      throw new Error('A decodable video track is required.');
    const duration = await abortable(video.computeDuration({ metadataOnly: true }), signal);
    if (!Number.isFinite(duration) || duration <= 0 || duration > MAX_ORIGINAL_SECONDS)
      throw new Error(
        `Video timing cannot be verified within the ${MAX_ORIGINAL_SECONDS}-second probe limit.`,
      );
    const audio = await abortable(input.getPrimaryAudioTrack(), signal);
    let audioSampleRate: number | undefined;
    if (audio !== null) {
      if (!(await abortable(audio.canDecode(), signal)))
        throw new Error('Audio track is unsupported.');
      if (
        !Number.isSafeInteger(audio.numberOfChannels) ||
        audio.numberOfChannels < 1 ||
        audio.numberOfChannels > 2
      )
        throw new Error('Audio channel count is unsupported.');
      audioSampleRate = audio.sampleRate;
      if (!Number.isSafeInteger(audioSampleRate) || audioSampleRate <= 0)
        throw new Error('Audio sample rate is invalid.');
    }
    const times: { time: number; duration: number }[] = [];
    let shortest = Infinity;
    const packets = new EncodedPacketSink(video).packets(undefined, undefined, {
      metadataOnly: true,
    });
    while (true) {
      const next = await abortable(packets.next(), signal);
      if (next.done) break;
      const { timestamp, duration: frameDuration } = next.value;
      if (
        !Number.isFinite(timestamp) ||
        timestamp < 0 ||
        !Number.isFinite(frameDuration) ||
        frameDuration <= 0
      )
        throw new Error('Video packet timing is invalid.');
      if (times.length >= MAX_VIDEO_PACKETS)
        throw new Error('Video packet timing exceeds the probe budget.');
      times.push({ time: timestamp, duration: frameDuration });
      shortest = Math.min(shortest, frameDuration);
    }
    if (times.length < 2) throw new Error('Insufficient video packet timing.');
    times.sort((a, b) => a.time - b.time);
    for (let index = 1; index < times.length; index += 1) {
      const interval = times[index]!.time - times[index - 1]!.time;
      if (!(interval > 0)) throw new Error('Video presentation timestamps are ambiguous.');
      shortest = Math.min(shortest, interval);
    }
    const shortestUs = Math.floor(shortest * 1_000_000);
    if (!Number.isSafeInteger(shortestUs) || shortestUs < 1)
      throw new Error('Video frame interval is not representable.');
    abortIfCancelled(signal);
    const clocks = {
      sourceFrameRate: { num: 1_000_000, den: shortestUs },
      ...(audioSampleRate === undefined ? {} : { audioSampleRate }),
    };
    if (!compare) return { clocks };
    const interval = (times.at(-1)!.time - times[0]!.time) / (times.length - 1);
    if (
      times.some(
        ({ time, duration: frameDuration }, index) =>
          Math.abs(time - (times[0]!.time + index * interval)) > 1e-6 ||
          Math.abs(frameDuration - interval) > 1e-6,
      )
    )
      throw new Error('Replacement requires a verifiable constant video frame clock.');
    let audioCoverage: { start: number; end: number } | undefined;
    if (audio !== null && audioSampleRate !== undefined) {
      const firstSample = Math.round(
        (await abortable(audio.getFirstTimestamp(), signal)) * audioSampleRate,
      );
      const audibleStart = Math.max(0, firstSample);
      const audibleEnd = Math.round(
        (await abortable(audio.computeDuration({ metadataOnly: true }), signal)) * audioSampleRate,
      );
      if (
        !Number.isSafeInteger(firstSample) ||
        !Number.isSafeInteger(audibleEnd) ||
        audibleEnd <= audibleStart ||
        audibleEnd > MAX_ORIGINAL_SECONDS * audioSampleRate
      )
        throw new Error('Replacement audio coverage cannot be verified.');
      // The remapped mixer rejects missing source samples. Require coverage across
      // the full video source so a saved curve can safely use either endpoint.
      if (audibleStart !== 0 || audibleEnd < Math.ceil(duration * audioSampleRate))
        throw new Error('Replacement audio does not cover the full video source.');

      let cursor = audibleStart;
      const packets = new AudioSampleSink(audio).samples();
      for (let count = 0; ; count++) {
        const next = await abortable(packets.next(), signal);
        if (next.done) break;
        const sample = next.value;
        try {
          const start = Math.round(sample.timestamp * audioSampleRate);
          const end = start + sample.numberOfFrames;
          if (
            count >= MAX_VIDEO_PACKETS ||
            sample.sampleRate !== audioSampleRate ||
            sample.numberOfChannels !== audio.numberOfChannels ||
            !Number.isSafeInteger(start) ||
            !Number.isSafeInteger(end) ||
            end <= start
          )
            throw new Error('Replacement audio coverage cannot be verified.');
          // AAC may decode priming before zero and padding past the final MP4 packet.
          const from = Math.max(start, audibleStart);
          const to = Math.min(end, audibleEnd);
          if (to <= from) continue;
          if (from !== cursor) throw new Error('Replacement audio coverage cannot be verified.');
          cursor = to;
        } finally {
          sample.close();
        }
      }
      if (cursor !== audibleEnd) throw new Error('Replacement audio coverage cannot be verified.');
      audioCoverage = { start: audibleStart, end: audibleEnd };
    }
    abortIfCancelled(signal);
    return { clocks, duration, times, audioCoverage, channels: audio?.numberOfChannels };
  } finally {
    input.dispose();
  }
}
