import type { JoyProjectV1 } from '@joy-media/project-schema';
import type { DecodedCompositionAudio, LookAudioClipPlacement } from './living-look-audio.js';
import { selectCompositionAudioClip } from '@joy-media/motion-core';
import { decodeLookAudioWindow, MAX_LOOK_AUDIO_INPUT_BYTES } from './look-audio-window.js';
export { selectCompositionAudioClip, type CompositionAudioClip } from '@joy-media/motion-core';

export interface LoadCompositionAudioDeps {
  readonly visual: JoyProjectV1;
  readonly resolveAssetUrl: (assetId: string) => Promise<string>;
  readonly fetchBytes?: (url: string, signal?: AbortSignal) => Promise<ArrayBuffer>;
  readonly decodeWindow?: typeof decodeLookAudioWindow;
  readonly signal?: AbortSignal;
}
export type LoadCompositionAudioResult =
  | {
      readonly kind: 'ready';
      readonly audio: DecodedCompositionAudio;
      readonly clip: LookAudioClipPlacement;
    }
  | { readonly kind: 'no-audio' }
  | { readonly kind: 'error'; readonly message: string };

async function fetchBoundedAudio(url: string, signal?: AbortSignal): Promise<ArrayBuffer> {
  const response = await fetch(url, signal === undefined ? undefined : { signal });
  if (!response.ok || response.body === null)
    throw new Error('The Look audio input is unavailable.');
  const reader = response.body.getReader(),
    chunks: Uint8Array[] = [];
  let length = 0,
    completed = false;
  try {
    while (true) {
      signal?.throwIfAborted();
      const result = await reader.read();
      if (result.done) {
        completed = true;
        break;
      }
      length += result.value.byteLength;
      if (length > MAX_LOOK_AUDIO_INPUT_BYTES)
        throw new Error('The Look audio input exceeds its encoded byte limit.');
      chunks.push(result.value);
    }
    if (length === 0) throw new Error('The Look audio input is empty.');
    const bytes = new Uint8Array(length);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return bytes.buffer;
  } finally {
    if (!completed) await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}
export async function loadCompositionAudioForLook(
  deps: LoadCompositionAudioDeps,
): Promise<LoadCompositionAudioResult> {
  deps.signal?.throwIfAborted();
  const clip = selectCompositionAudioClip(deps.visual);
  if (clip === undefined) return { kind: 'no-audio' };
  try {
    const url = await deps.resolveAssetUrl(clip.assetId);
    deps.signal?.throwIfAborted();
    const bytes = await (deps.fetchBytes ?? fetchBoundedAudio)(url, deps.signal);
    deps.signal?.throwIfAborted();
    const decoded = await (deps.decodeWindow ?? decodeLookAudioWindow)(
      bytes,
      { sourceInUs: clip.sourceInUs, durationUs: clip.durationUs },
      deps.signal,
    );
    deps.signal?.throwIfAborted();
    if (decoded.channels.length < 1 || decoded.channels.length > 2)
      throw new Error('Audio must be mono or stereo to bake motion from it.');
    return {
      kind: 'ready',
      audio: {
        sampleRate: decoded.sampleRate,
        channels: decoded.channels,
        sourceOffsetUs: Math.round((decoded.firstSample / decoded.sampleRate) * 1_000_000),
      },
      clip: {
        compositionStartUs: clip.startUs,
        compositionDurationUs: clip.durationUs,
        sourceAnchorUs: clip.sourceInUs,
        sourcePerComposition: { numerator: 1, denominator: 1 },
      },
    };
  } catch (error) {
    if (deps.signal?.aborted === true) throw deps.signal.reason;
    return {
      kind: 'error',
      message: error instanceof Error ? error.message.slice(0, 200) : 'audio decode failed',
    };
  }
}
