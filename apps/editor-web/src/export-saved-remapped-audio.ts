import {
  evaluateRetimeSourceBinding,
  type RetimeAudioBindingClass,
  type RetimeAudioCoverageState,
  type RetimeSourceBindingDecision,
} from '@joy-media/audio-core';
import type { VideoClip } from '@joy-media/project-schema';
import {
  renderRemappedAudio,
  remappedAudioOutputFrames,
  type RemappedAudioSelection,
} from './export-audio.js';
import { remappedAudioBlocks } from './remapped-audio-blocks.js';
import {
  openStrictExportAudioWindowSession,
  type StrictExportAudioWindowSession,
} from './export-audio-window.js';
import type { ExportMediaSource } from './project-media-resolver.js';

const MAX_OUTPUT_FRAMES = 1_000_000;

export interface SavedRemappedBindingMetadata {
  readonly hashAndBytesVerified?: boolean | undefined;
  readonly allowQualifiedReplacement?: boolean | undefined;
  readonly detachedProvenanceVerified?: boolean | undefined;
  readonly isDetached?: boolean | undefined;
  readonly isProxy?: boolean | undefined;
}

export interface SavedRemappedSource extends SavedRemappedBindingMetadata {
  readonly clip: VideoClip;
  readonly source: ExportMediaSource;
  readonly revision: string | undefined;
  readonly replacementAssetId: string | undefined;
  readonly signal: AbortSignal;
  readonly assertCurrent: (signal: AbortSignal) => Promise<void>;
}

export function evaluateSavedRetimeBinding(
  options: Pick<SavedRemappedSource, 'clip' | 'source' | 'revision' | 'replacementAssetId'> &
    SavedRemappedBindingMetadata & {
      readonly coverage?: RetimeAudioCoverageState | undefined;
    },
): RetimeSourceBindingDecision {
  const bindingClass: RetimeAudioBindingClass =
    options.isProxy === true
      ? 'proxy'
      : options.source.source !== 'desktop'
        ? 'unverified-browser'
        : options.source.provenance === 'project-folder-original'
          ? options.isDetached === true && options.detachedProvenanceVerified !== true
            ? 'detached-audio'
            : options.replacementAssetId !== undefined
              ? 'replacement-audio'
              : options.isDetached === true
                ? 'detached-audio'
                : 'project-folder-original'
          : 'offline';
  return evaluateRetimeSourceBinding({
    bindingClass,
    sourceHost: options.source.source === 'desktop' ? 'desktop' : 'browser',
    savedRevision: options.source.savedRevision,
    expectedRevision: options.revision,
    coverage: options.coverage ?? 'complete',
    assetKind: options.clip.speedCurve?.kind ?? 'other',
    hashAndBytesVerified: options.hashAndBytesVerified ?? true,
    allowQualifiedReplacement: options.allowQualifiedReplacement,
    detachedProvenanceVerified: options.detachedProvenanceVerified,
  });
}

/**
 * Shared fail-closed binding assertion for both saved and projected remap-audio
 * routes so lifting remap limitations can never introduce a weaker access path.
 */
export function assertSavedRetimeBinding(
  options: Pick<SavedRemappedSource, 'clip' | 'source' | 'revision' | 'replacementAssetId'> &
    SavedRemappedBindingMetadata,
  coverage: RetimeAudioCoverageState = 'complete',
): Extract<RetimeSourceBindingDecision, { readonly ok: true }> {
  if (options.clip.timeRemap === undefined) {
    throw new Error(
      'Time-remapped audio requires a saved folder original without replacement audio',
    );
  }
  const binding = evaluateSavedRetimeBinding({ ...options, coverage });
  if (!binding.ok) {
    if (binding.code === 'MISSING_OR_PARTIAL_COVERAGE') {
      throw new Error(`Time-remapped audio has missing decoded coverage: ${binding.reason}`);
    }
    if (binding.code === 'REPLACEMENT_NOT_QUALIFIED') {
      throw new Error(
        `Time-remapped audio requires a saved folder original without replacement audio: ${binding.reason}`,
      );
    }
    throw new Error(
      `Time-remapped audio requires a verified saved folder original (${binding.code}): ${binding.reason}`,
    );
  }
  return binding;
}

async function verifySavedSource(options: SavedRemappedSource) {
  const { signal, assertCurrent } = options;
  signal.throwIfAborted();
  assertSavedRetimeBinding(options, 'complete');
  await assertCurrent(signal);
  signal.throwIfAborted();
}

/** The caller owns the decoder until export or playback ends. */
export async function openVerifiedRemappedAudio(options: SavedRemappedSource) {
  await verifySavedSource(options);
  const { source, signal, clip } = options;
  const response = await fetch(source.url, { signal, cache: 'no-store' });
  if (!response.ok) throw new Error('Saved original audio is unavailable');
  const blob = await response.blob();
  signal.throwIfAborted();
  return openStrictExportAudioWindowSession({ blob, signal, label: clip.assetId });
}

interface PreparedRemapOptions {
  readonly clip: VideoClip;
  readonly selection?: RemappedAudioSelection;
  readonly muted?: boolean;
  readonly outputSampleRate: number;
  readonly signal: AbortSignal;
}

export function prepareSavedRemappedAudio(
  options: SavedRemappedSource & PreparedRemapOptions,
): Promise<readonly Float32Array[]> {
  return prepareRemappedPcm(
    options,
    () => openVerifiedRemappedAudio(options),
    async () => {
      await options.assertCurrent(options.signal);
    },
    () => verifySavedSource(options),
    () => {
      const decision = assertSavedRetimeBinding(options, 'no-audio-track');
      if (!decision.silentVideoOnly) {
        throw new Error('Time-remapped audio has missing decoded coverage');
      }
    },
  );
}

/**
 * The offscreen worker obtains immutable, hash-verified media through its
 * private saved-folder asset route. The host revalidates the owning revision
 * before it publishes the worker's result.
 */
export function prepareWorkerSavedRemappedAudio(
  options: PreparedRemapOptions & {
    readonly expectedBytes: number;
    readonly loadVerifiedOriginal: (signal: AbortSignal) => Promise<Blob | undefined>;
    readonly binding?: {
      readonly bindingClass: RetimeAudioBindingClass;
      readonly savedRevision: string | undefined;
      readonly expectedRevision: string | undefined;
      readonly hashAndBytesVerified: boolean;
      readonly allowQualifiedReplacement?: boolean | undefined;
      readonly detachedProvenanceVerified?: boolean | undefined;
    };
  },
): Promise<readonly Float32Array[]> {
  const { clip, signal, binding } = options;
  const verifyWorkerBinding = (coverage: RetimeAudioCoverageState) => {
    if (binding === undefined) {
      if (coverage === 'no-audio-track' && clip.speedCurve?.kind !== 'video') {
        throw new Error('Time-remapped audio has missing decoded coverage');
      }
      return;
    }
    const decision = evaluateRetimeSourceBinding({
      ...binding,
      sourceHost: 'desktop',
      coverage,
      assetKind: clip.speedCurve?.kind ?? 'other',
    });
    if (!decision.ok) {
      if (decision.code === 'MISSING_OR_PARTIAL_COVERAGE') {
        throw new Error(`Time-remapped audio has missing decoded coverage: ${decision.reason}`);
      }
      throw new Error(
        `Time-remapped audio requires a verified saved folder original (${decision.code}): ${decision.reason}`,
      );
    }
    if (coverage === 'no-audio-track' && !decision.silentVideoOnly) {
      throw new Error('Time-remapped audio has missing decoded coverage');
    }
  };
  return prepareRemappedPcm(
    options,
    async () => {
      verifyWorkerBinding('complete');
      const blob = await options.loadVerifiedOriginal(signal);
      signal.throwIfAborted();
      if (blob === undefined || blob.size !== options.expectedBytes)
        throw new Error('The saved original audio is unavailable or changed.');
      return openStrictExportAudioWindowSession({ blob, signal, label: clip.assetId });
    },
    () => signal.throwIfAborted(),
    () => {
      verifyWorkerBinding('complete');
      signal.throwIfAborted();
    },
    () => verifyWorkerBinding('no-audio-track'),
  );
}

async function prepareRemappedPcm(
  options: PreparedRemapOptions,
  open: () => Promise<StrictExportAudioWindowSession>,
  recheck: () => void | Promise<void>,
  verifyWithoutDecoding = recheck,
  verifyNoAudioTrack: () => void = () => {
    if (options.clip.speedCurve?.kind !== 'video') {
      throw new Error('Time-remapped audio has missing decoded coverage');
    }
  },
): Promise<readonly Float32Array[]> {
  const { clip, outputSampleRate, signal } = options;
  signal.throwIfAborted();
  const { firstFrame, endFrame } = remappedAudioOutputFrames(
    clip,
    outputSampleRate,
    options.selection,
  );
  if (options.muted || firstFrame === endFrame) {
    await verifyWithoutDecoding();
    signal.throwIfAborted();
    return [new Float32Array(0)];
  }
  const length = endFrame - firstFrame;
  const session = await open();
  if (session.status === 'no-audio') {
    signal.throwIfAborted();
    verifyNoAudioTrack();
    await recheck();
    signal.throwIfAborted();
    // The mixer already skips empty channels. A long video-only curve has no PCM to allocate.
    return [new Float32Array(length <= MAX_OUTPUT_FRAMES ? length : 0)];
  }
  try {
    // The mixer still consumes a complete output buffer, even though source reads are bounded.
    if (length > MAX_OUTPUT_FRAMES) throw new RangeError('Remapped audio output is too long');
    let output: Float32Array[] | undefined;
    let lastYield = performance.now();
    for (const block of remappedAudioBlocks(
      clip,
      session.sampleRate,
      outputSampleRate,
      options.selection,
    )) {
      signal.throwIfAborted();
      const decoded = await session.read({
        startSample: block.startSample,
        endSample: block.endSample,
      });
      signal.throwIfAborted();
      if (decoded.status !== 'complete')
        throw new Error('Time-remapped audio has missing decoded coverage');
      const channels = await renderRemappedAudio(
        decoded.channels,
        session.sampleRate,
        outputSampleRate,
        clip,
        decoded.firstSample,
        signal,
        { ...options.selection, frames: block },
      );
      signal.throwIfAborted();
      output ??= channels.map(() => new Float32Array(length));
      if (channels.length !== output.length)
        throw new Error('Audio channel count changed while decoding');
      channels.forEach((channel, index) =>
        output![index]!.set(channel, block.firstFrame - firstFrame),
      );
      if (block.endFrame < endFrame && performance.now() - lastYield >= 6) {
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
        lastYield = performance.now();
      }
    }
    if (!output) throw new Error('Time-remapped audio has missing decoded coverage');
    await recheck();
    signal.throwIfAborted();
    return output;
  } finally {
    session.dispose();
  }
}
