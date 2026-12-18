import type { JoyProjectV1 } from '@joy-media/project-schema';

export interface ContextualLockStripState {
  readonly locked: boolean;
  readonly trackId?: string;
  readonly trackLabel: string;
  readonly message: string;
  readonly unlockLabel: string;
}

/**
 * Resolves one human-named contextual track lock strip from the raw edit block reason
 * and project/track metadata so locked transforms never repeat six raw-ID errors.
 */
export function resolveContextualLockStrip(options: {
  readonly ownerLockReason?: string;
  readonly selectedTrackName?: string;
  readonly lockedTrackId?: string;
  readonly project?: JoyProjectV1;
}): ContextualLockStripState {
  const { ownerLockReason, selectedTrackName, lockedTrackId, project } = options;
  if (ownerLockReason === undefined) {
    return {
      locked: false,
      trackLabel: selectedTrackName ?? '',
      message: '',
      unlockLabel: '',
    };
  }

  let resolvedTrackId = lockedTrackId;
  let humanName = selectedTrackName?.trim();

  if (project !== undefined) {
    const comp = project.compositions[project.rootCompositionId];
    const tracks = comp?.tracks ?? [];
    const matched =
      resolvedTrackId !== undefined
        ? tracks.find((t) => t.id === resolvedTrackId)
        : tracks.find(
            (t) =>
              t.locked === true &&
              (humanName === undefined || t.name === humanName || t.id === humanName),
          );
    if (matched !== undefined) {
      resolvedTrackId = matched.id;
      if (!humanName) humanName = matched.name || matched.id;
    }
  }

  const trackLabel = humanName && humanName.length > 0 ? humanName : 'Track';
  return {
    locked: true,
    ...(resolvedTrackId === undefined ? {} : { trackId: resolvedTrackId }),
    trackLabel,
    message: `${trackLabel} is locked. Unlock to edit transform and clip properties.`,
    unlockLabel: `Unlock ${trackLabel}`,
  };
}
