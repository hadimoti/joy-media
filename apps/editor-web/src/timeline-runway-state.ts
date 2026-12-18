import { POINTER_FOCUS_ATTRIBUTE } from './focus-modality.js';

export type TimelineRunwayFamily = 'visual' | 'audio';

export interface TimelineRunwayTrackSnapshot {
  readonly id: string;
  readonly family: TimelineRunwayFamily;
  readonly visible: boolean;
  readonly locked: boolean;
}

export interface TimelineRunwayDragPayload {
  readonly active: boolean;
  readonly assetFamily?: TimelineRunwayFamily;
  readonly pointerY?: number;
}

export interface TimelineRunwayPlacementFeedback {
  /** Strictly false at rest (idle): no idle runway labels or dashed chrome. */
  readonly showPlacementCue: boolean;
  readonly compatible: boolean;
  /** Always valid for creating a new layer when empty, all-hidden, or all-locked. */
  readonly canCreateNewLayer: boolean;
  readonly targetMode: 'existing-track' | 'new-track';
  readonly targetTrackId?: string;
  readonly insertionIndex: number;
  readonly accessibleAnnouncement: string;
}

/**
 * Evaluates quiet-at-rest runway presentation and placement target resolution:
 * - Idle state renders zero visible runway labels or dashed noise.
 * - Compatible drag alone activates temporary placement feedback.
 * - Empty, all-hidden, and all-locked track stacks always remain valid add-layer targets
 *   by allocating a new unlocked/visible layer in the matching family.
 */
export function resolveTimelineRunwayState(options: {
  readonly family: TimelineRunwayFamily;
  readonly tracks: readonly TimelineRunwayTrackSnapshot[];
  readonly drag: TimelineRunwayDragPayload;
  readonly preferredTrackId?: string;
}): TimelineRunwayPlacementFeedback {
  const { family, tracks, drag, preferredTrackId } = options;
  const familyTracks = tracks.filter((track) => track.family === family);
  const openTarget =
    preferredTrackId !== undefined
      ? familyTracks.find((t) => t.id === preferredTrackId && t.visible && !t.locked)
      : undefined;

  const compatible = drag.active && drag.assetFamily === family;
  const insertionIndex = family === 'visual' ? 0 : familyTracks.length;

  if (openTarget !== undefined) {
    return {
      showPlacementCue: compatible,
      compatible,
      canCreateNewLayer: true,
      targetMode: 'existing-track',
      targetTrackId: openTarget.id,
      insertionIndex,
      accessibleAnnouncement: compatible
        ? `Drop to place on ${openTarget.id}`
        : `Add ${family} layer`,
    };
  }

  return {
    showPlacementCue: compatible,
    compatible,
    canCreateNewLayer: true,
    targetMode: 'new-track',
    insertionIndex,
    accessibleAnnouncement: compatible
      ? `Drop to create a new ${family} track`
      : `Add new ${family} track`,
  };
}

/**
 * Resolves exact placement index from a pointer Y coordinate inside a runway band
 * (keeping drag coordinate placement and keyboard/add-menu placement synchronized).
 */
export function resolveRunwayDropInsertionIndex(options: {
  readonly family: TimelineRunwayFamily;
  readonly familyTrackCount: number;
  readonly runwayTopPx: number;
  readonly runwayHeightPx: number;
  readonly pointerYPx: number;
}): number {
  const { family, familyTrackCount, runwayTopPx, runwayHeightPx, pointerYPx } = options;
  if (familyTrackCount === 0) return 0;
  if (family === 'visual') {
    // Top visual runway adds above top visual layer (index 0).
    return pointerYPx <= runwayTopPx + Math.max(1, runwayHeightPx) ? 0 : familyTrackCount;
  }
  // Bottom audio runway appends below existing audio stack.
  return familyTrackCount;
}

/**
 * Enforces UX-116-SPACE on track controls (mute, solo, lock, visibility, add-track):
 * - When the button holds pointer-retained focus (`data-joy-pointer-focus`), Space MUST NOT
 *   re-trigger the track control (so Space routes cleanly to global transport play/pause).
 * - When intentionally focused via keyboard (Tab/Arrow/F6, no pointer-focus marker),
 *   Space activates the track control normally.
 */
export function shouldTrackControlActivateOnSpace(
  control: HTMLElement | null,
  event: Pick<KeyboardEvent, 'key' | 'code' | 'altKey' | 'ctrlKey' | 'metaKey' | 'isComposing'>,
): boolean {
  if (control === null) return false;
  if (event.isComposing || event.altKey || event.ctrlKey || event.metaKey) return false;
  if (event.key !== ' ' && event.key !== 'Spacebar' && event.code !== 'Space') return false;
  if (control.hasAttribute(POINTER_FOCUS_ATTRIBUTE)) return false;
  return true;
}
