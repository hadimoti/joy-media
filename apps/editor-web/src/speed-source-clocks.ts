import { ALL_FORMATS, BlobSource, EncodedPacketSink, Input } from 'mediabunny';
import { abortable, abortIfCancelled } from './export-seek-target.js';

const MAX_VIDEO_SECONDS = 60;
const MAX_VIDEO_PACKETS = 10_000;

/** Probe all video packet times on a bounded original; never substitute an average frame rate. */
export async function probeSpeedSourceClocks(
  blob: Blob,
  signal: AbortSignal,
): Promise<{ sourceFrameRate: { num: number; den: number }; audioSampleRate?: number }> {
  abortIfCancelled(signal);
  const input = new Input({ formats: ALL_FORMATS, source: new BlobSource(blob) });
  try {
    const video = await abortable(input.getPrimaryVideoTrack(), signal);
    if (video === null || !(await abortable(video.canDecode(), signal)))
      throw new Error('A decodable video track is required.');
    const duration = await abortable(video.computeDuration({ metadataOnly: true }), signal);
    if (!Number.isFinite(duration) || duration <= 0 || duration > MAX_VIDEO_SECONDS)
      throw new Error('Video timing cannot be verified within the 60-second probe limit.');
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
    const times: number[] = [];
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
      times.push(timestamp);
      shortest = Math.min(shortest, frameDuration);
    }
    if (times.length < 2) throw new Error('Insufficient video packet timing.');
    times.sort((a, b) => a - b);
    for (let index = 1; index < times.length; index += 1) {
      const interval = times[index]! - times[index - 1]!;
      if (!(interval > 0)) throw new Error('Video presentation timestamps are ambiguous.');
      shortest = Math.min(shortest, interval);
    }
    const shortestUs = Math.floor(shortest * 1_000_000);
    if (!Number.isSafeInteger(shortestUs) || shortestUs < 1)
      throw new Error('Video frame interval is not representable.');
    abortIfCancelled(signal);
    return {
      sourceFrameRate: { num: 1_000_000, den: shortestUs },
      ...(audioSampleRate === undefined ? {} : { audioSampleRate }),
    };
  } finally {
    input.dispose();
  }
}
