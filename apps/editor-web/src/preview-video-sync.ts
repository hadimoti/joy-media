import type { AssetRecordV1 } from '@joy-media/project-schema';

/** Bounded retries when a paused preview decode is superseded solely by a revision/save advance. */
export const MAX_PAUSED_PREVIEW_REVISION_RETRIES = 4;

/**
 * Stable structural key for ProjectMediaResolver inputs (`project.id` and `project.assets`).
 * Non-asset edits (text insertion, transforms, look changes, post-export metadata sync) may
 * produce a fresh visualProject/assets object reference with identical asset records; keeping
 * the resolver stable across those edits avoids tearing down the live `<video>` element.
 */
export function mediaResolverAssetsSignature(
  projectId: string,
  assets: Readonly<Record<string, AssetRecordV1>>,
): string {
  const entries = Object.keys(assets)
    .sort()
    .map((id) => {
      const asset = assets[id];
      return [
        id,
        asset?.id ?? '',
        asset?.kind ?? '',
        asset?.sha256 ?? '',
        asset?.bytes ?? null,
        asset?.originalIdentity ?? null,
        asset?.descriptor ?? null,
      ];
    });
  return JSON.stringify([projectId, entries]);
}

/**
 * Resolves the clip ID whose frame is currently on screen so `shouldRetainPreviewVideoFrame`
 * compares against the real displayed video frame instead of a stale decoder-mount ref.
 */
export function resolveRetainedPreviewClipId(
  displayedClipId: string | undefined,
  decoderActiveClipId: string | undefined,
): string | undefined {
  return displayedClipId ?? decoderActiveClipId;
}

/**
 * Whether a paused preview sync that exited because `originalOwnerCurrent()` turned false
 * should immediately retry against the latest project/confirmed-save revision.
 *
 * Never retries for live playback, superseded epochs, project/session switches, or an original
 * that was actually flagged as changed/tampered on disk.
 */
export function shouldRetryPausedPreviewSync(input: {
  readonly play: boolean;
  readonly epochCurrent: boolean;
  readonly sameProjectAndSession: boolean;
  readonly ownerRevisionChanged: boolean;
  readonly savedRevisionChanged: boolean;
  readonly activeOriginalClearedByRevisionChange: boolean;
  readonly originalMarkedChanged: boolean;
  readonly attempt: number;
  readonly maxAttempts?: number;
}): boolean {
  const maxAttempts = input.maxAttempts ?? MAX_PAUSED_PREVIEW_REVISION_RETRIES;
  return (
    !input.play &&
    input.epochCurrent &&
    input.sameProjectAndSession &&
    !input.originalMarkedChanged &&
    input.attempt < maxAttempts &&
    (input.ownerRevisionChanged ||
      input.savedRevisionChanged ||
      input.activeOriginalClearedByRevisionChange)
  );
}

/**
 * Whether the paused Program Monitor is missing the decoded video frame for the active video
 * clip under the playhead (for example on a fresh timeline after adding V1/V2 or inserting a
 * title while autosave settled) and should automatically sync without requiring manual scrubbing.
 */
export function needsPausedPreviewVideoResync(input: {
  readonly playing: boolean;
  readonly audioHydrated: boolean;
  readonly hasDecoder: boolean;
  readonly activeClipId: string | undefined;
  readonly activeAssetId: string | undefined;
  readonly displayedClipId: string | undefined;
  readonly isAssetOffline: boolean;
  readonly isOriginalChanged: boolean;
}): boolean {
  if (input.playing || !input.audioHydrated || !input.hasDecoder) return false;
  if (input.activeClipId === undefined || input.activeAssetId === undefined) return false;
  if (input.isAssetOffline || input.isOriginalChanged) return false;
  return input.displayedClipId !== input.activeClipId;
}

/**
 * Whether a failed monitor-original liveness check still belongs to the active
 * project draft and confirmed saved revision (a real on-disk original change or
 * unavailability) rather than an expected stale-revision transition while a
 * local edit (such as a live Clip Look change or Undo) or native autosave
 * advances the project head.
 */
export function shouldTreatMonitorOriginalCheckFailureAsChanged(input: {
  readonly activeStillCurrent: boolean;
  readonly activeProjectId: string;
  readonly currentProjectId: string;
  readonly activeOwnerRevision: string;
  readonly currentOwnerRevision: string;
  readonly activeSavedRevision: string;
  readonly currentSavedRevision: string | undefined;
  readonly liveConfirmedRevision: string | undefined;
}): boolean {
  if (!input.activeStillCurrent) return false;
  if (input.activeProjectId !== input.currentProjectId) return false;
  if (input.activeOwnerRevision !== input.currentOwnerRevision) return false;
  if (input.activeSavedRevision !== input.currentSavedRevision) return false;
  if (
    input.liveConfirmedRevision !== undefined &&
    input.liveConfirmedRevision !== input.activeSavedRevision
  ) {
    return false;
  }
  return true;
}
