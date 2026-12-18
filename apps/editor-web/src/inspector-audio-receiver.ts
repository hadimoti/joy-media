export interface ClipAudioDspDescriptor {
  readonly id: string;
  readonly label: string;
  readonly available: boolean;
  readonly enabled: boolean;
  readonly bypassed?: boolean;
  readonly unavailableReason?: string;
}

export interface ClipAudioReceiverSummary {
  readonly clipId: string;
  readonly trackId?: string;
  readonly fadeInSec: number;
  readonly fadeOutSec: number;
  readonly activeDspCount: number;
  readonly dspItems: readonly (ClipAudioDspDescriptor & {
    readonly isActiveProcessing: boolean;
    readonly statusText: string;
  })[];
}

export type MixerRouteIntent =
  | { readonly scope: 'track-mixer'; readonly trackId?: string; readonly mutatesClipState: false }
  | { readonly scope: 'master-mixer'; readonly mutatesClipState: false };

/**
 * Evaluates clip audio DSP descriptors truthfully:
 * - Only available + enabled + non-bypassed DSP counts as active processing.
 * - Unavailable DSP stays explicitly disabled with its reason; no decorative "enabled" pill
 *   ever claims processing that is off or unavailable.
 */
export function buildClipAudioReceiverSummary(options: {
  readonly clipId: string;
  readonly trackId?: string;
  readonly fadeInUs?: number;
  readonly fadeOutUs?: number;
  readonly dspItems?: readonly ClipAudioDspDescriptor[];
}): ClipAudioReceiverSummary {
  const { clipId, trackId, fadeInUs = 0, fadeOutUs = 0, dspItems = [] } = options;
  let activeDspCount = 0;

  const normalized = dspItems.map((item) => {
    const isActiveProcessing = item.available && item.enabled && item.bypassed !== true;
    if (isActiveProcessing) activeDspCount += 1;
    const statusText = !item.available
      ? (item.unavailableReason ?? 'Unavailable')
      : isActiveProcessing
        ? 'Active'
        : 'Off';
    return {
      ...item,
      isActiveProcessing,
      statusText,
    };
  });

  return {
    clipId,
    ...(trackId === undefined ? {} : { trackId }),
    fadeInSec: Math.max(0, Math.round((fadeInUs / 1_000_000) * 100) / 100),
    fadeOutSec: Math.max(0, Math.round((fadeOutUs / 1_000_000) * 100) / 100),
    activeDspCount,
    dspItems: normalized,
  };
}

/**
 * Routes track and master mixer requests to the qualified mixer without mutating clip state.
 */
export function createMixerRouteIntent(
  scope: 'track-mixer' | 'master-mixer',
  trackId?: string,
): MixerRouteIntent {
  if (scope === 'track-mixer') {
    return {
      scope: 'track-mixer',
      ...(trackId === undefined ? {} : { trackId }),
      mutatesClipState: false,
    };
  }
  return { scope: 'master-mixer', mutatesClipState: false };
}
