/**
 * Complete Mixer relocation parity ledger (5D-09).
 *
 * Maps every legacy Audio Mix / right-dock Audio / Monitor mini-meter capability
 * to its qualified receiver (`TimelineMasterMeter`, `TimelineAudioMixerPopover`,
 * `InspectorPanel` clip audio receiver, or `UnifiedSettingsDialog`) so duplicate
 * launchers are retired ONLY after 100% parity is verified.
 */

export type MixerRelocationReceiver =
  | 'timeline-master-meter'
  | 'timeline-audio-mixer-popover'
  | 'inspector-audio-receiver'
  | 'unified-settings-local-runtimes';

export interface MixerRelocationCapabilityRow {
  readonly id: string;
  readonly legacySurface: 'create-audio-mix' | 'right-dock-audio' | 'monitor-mini-meter';
  readonly capability: string;
  readonly receiver: MixerRelocationReceiver;
  readonly controlTestId: string;
  readonly persistedOwner: 'project-document' | 'session-preference' | 'live-runtime';
  readonly verified: boolean;
}

export const MIXER_RELOCATION_PARITY_LEDGER: readonly MixerRelocationCapabilityRow[] =
  Object.freeze([
    {
      id: 'master-stereo-sample-peak',
      legacySurface: 'monitor-mini-meter',
      capability: 'Live post-master stereo L/R sample-peak bars, 1.5s hold, and -∞ silence readout',
      receiver: 'timeline-master-meter',
      controlTestId: 'timeline-master-meter',
      persistedOwner: 'live-runtime',
      verified: true,
    },
    {
      id: 'master-overload-latch-reset',
      legacySurface: 'monitor-mini-meter',
      capability: 'Independent overload latch reset button separate from Mixer toggle',
      receiver: 'timeline-master-meter',
      controlTestId: 'timeline-meter-reset',
      persistedOwner: 'live-runtime',
      verified: true,
    },
    {
      id: 'master-bus-gain-mute',
      legacySurface: 'create-audio-mix',
      capability: 'Master bus gain (-48..+12 dB) slider, numeric dB input, and Mute toggle',
      receiver: 'timeline-audio-mixer-popover',
      controlTestId: 'timeline-mixer-master-strip',
      persistedOwner: 'project-document',
      verified: true,
    },
    {
      id: 'master-limiter-controls',
      legacySurface: 'create-audio-mix',
      capability: 'Master peak limiter enable checkbox, ceiling (-0.3/-1/-3 dB), and release (ms)',
      receiver: 'timeline-audio-mixer-popover',
      controlTestId: 'timeline-mixer-limiter-toggle',
      persistedOwner: 'project-document',
      verified: true,
    },
    {
      id: 'master-loudness-normalization',
      legacySurface: 'create-audio-mix',
      capability: 'Master loudness normalization target (-14/-16/-24 LUFS / Off)',
      receiver: 'timeline-audio-mixer-popover',
      controlTestId: 'timeline-mixer-normalize',
      persistedOwner: 'session-preference',
      verified: true,
    },
    {
      id: 'per-track-strips-stable-id',
      legacySurface: 'right-dock-audio',
      capability:
        'Scrollable per-track Gain, Pan, Mute, Solo, and mini stereo meter bound to trackId',
      receiver: 'timeline-audio-mixer-popover',
      controlTestId: 'timeline-mixer-tracks-section',
      persistedOwner: 'project-document',
      verified: true,
    },
    {
      id: 'runtime-setup-handoff',
      legacySurface: 'right-dock-audio',
      capability: 'Local audio/speech runtime setup & recovery routed to Unified Settings',
      receiver: 'unified-settings-local-runtimes',
      controlTestId: 'timeline-mixer-settings-link',
      persistedOwner: 'session-preference',
      verified: true,
    },
  ]);

export function canRetireDuplicateAudioLaunchers(
  ledger: readonly MixerRelocationCapabilityRow[] = MIXER_RELOCATION_PARITY_LEDGER,
): { readonly ready: boolean; readonly unverifiedIds: readonly string[] } {
  const unverifiedIds = ledger.filter((row) => !row.verified).map((row) => row.id);
  return {
    ready: ledger.length > 0 && unverifiedIds.length === 0,
    unverifiedIds,
  };
}
