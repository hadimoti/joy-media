import {
  decodeLookAudioWindow,
  MAX_LOOK_AUDIO_INPUT_BYTES,
  MAX_LOOK_AUDIO_PCM_BYTES,
  type LookAudioSourceWindow,
} from './look-audio-window.js';

/** Serialize the same bounded source window used by the Desktop Look panel. */
export async function decodeHeadlessLookAudio(
  input: ArrayBuffer,
  window: LookAudioSourceWindow,
  decodeWindow: typeof decodeLookAudioWindow = decodeLookAudioWindow,
): Promise<{
  bytes: ArrayBuffer;
  sampleRate: number;
  channels: number;
  frames: number;
  firstSample: number;
  format: 'f32le-planar';
}> {
  if (input.byteLength === 0 || input.byteLength > MAX_LOOK_AUDIO_INPUT_BYTES)
    throw new Error('The Look audio input exceeds its encoded byte limit.');
  const decoded = await decodeWindow(input, window);
  const channels = decoded.channels.length,
    frames = decoded.channels[0]?.length ?? 0;
  const sampleRate = decoded.sampleRate;
  if (
    (channels !== 1 && channels !== 2) ||
    !Number.isSafeInteger(frames) ||
    frames < 1 ||
    !Number.isSafeInteger(sampleRate) ||
    sampleRate < 8000 ||
    sampleRate > 192000 ||
    !Number.isSafeInteger(decoded.firstSample) ||
    decoded.firstSample < 0 ||
    decoded.firstSample !== Math.floor((window.sourceInUs / 1_000_000) * sampleRate) ||
    frames >
      Math.ceil(((window.sourceInUs + window.durationUs) / 1_000_000) * sampleRate) -
        decoded.firstSample ||
    frames * channels * 4 > MAX_LOOK_AUDIO_PCM_BYTES
  )
    throw new Error('Look audio must decode to a bounded mono or stereo source window.');
  const bytes = new ArrayBuffer(frames * channels * 4),
    view = new DataView(bytes);
  for (let channel = 0; channel < channels; channel++) {
    const data = decoded.channels[channel]!;
    if (data.length !== frames) throw new Error('The decoded audio channel length changed.');
    for (let i = 0; i < frames; i++) {
      if (!Number.isFinite(data[i]))
        throw new Error('The decoder returned non-finite audio samples.');
      view.setFloat32((channel * frames + i) * 4, data[i]!, true);
    }
  }
  return {
    bytes,
    sampleRate,
    channels,
    frames,
    firstSample: decoded.firstSample,
    format: 'f32le-planar',
  };
}
