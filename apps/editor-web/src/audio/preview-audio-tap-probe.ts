/**
 * Typed bridge for live post-master stereo meter tap verification (5D-01 / 5D-08).
 * Browser-safe (zero `node:*` imports).
 */

import type { AudioPathStereoMeterSnapshot } from '@joy-media/audio-core';
import type { PreviewMeterSourceKind } from '../preview-mix-bus.js';

export interface PreviewAudioMeterProbeHandle {
  readonly speakerRouteCount: () => number;
  readonly contextState: () => AudioContextState;
  readonly hasMixBus: () => boolean;
  readonly connectedSourceKinds: () => readonly PreviewMeterSourceKind[];
  readonly recordSourceKind: (kind: PreviewMeterSourceKind) => void;
  readonly sample: (options?: {
    readonly available?: boolean;
    readonly channelCount?: 1 | 2;
  }) => AudioPathStereoMeterSnapshot;
  readonly playLivePostMasterTone: (options: {
    readonly left: readonly number[] | Float32Array;
    readonly right?: readonly number[] | Float32Array;
    readonly kind?: PreviewMeterSourceKind;
    readonly channelCount?: 1 | 2;
    readonly durationMs?: number;
  }) => Promise<AudioPathStereoMeterSnapshot>;
}

export function getActivePreviewAudioMeterProbe(): PreviewAudioMeterProbeHandle | undefined {
  if (typeof globalThis === 'undefined') return undefined;
  return (globalThis as { __joyPreviewAudioMeterProbe?: PreviewAudioMeterProbeHandle })
    .__joyPreviewAudioMeterProbe;
}
