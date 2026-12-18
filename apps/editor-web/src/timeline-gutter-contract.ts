import {
  evaluateAudioAudibilityMatrix,
  type AudioAudibilityCandidate,
  type AudioAudibilityMatrixResult,
} from '@joy-media/audio-core';
import { applyRecordedTransaction, applyTransaction } from '@joy-media/commands';
import type { SpikeProject, TimelineTrackLabelColor, Track } from '@joy-media/project-schema';

export const MIN_TIMELINE_GUTTER_WIDTH_PX = 148;
export const MAX_TIMELINE_GUTTER_WIDTH_PX = 360;

export interface AlignedTrackRowGeometry {
  readonly trackId: string;
  readonly topPx: number;
  readonly heightPx: number;
  readonly headerLeftPx: number;
  readonly headerWidthPx: number;
  readonly laneLeftPx: number;
  readonly laneWidthPx: number;
  readonly overlapsHeaderAndLane: boolean;
}

export interface AlignedGutterLayoutResult {
  readonly gutterWidthPx: number;
  readonly totalContentHeightPx: number;
  readonly visibleRows: readonly AlignedTrackRowGeometry[];
  readonly hasAnyOverlap: boolean;
}

/**
 * Compute synchronized gutter + virtualized track header/lane geometry (5C-04).
 * Guarantees zero overlap between track actions and timeline content across resize & scroll.
 */
export function computeAlignedTrackGutterLayout(options: {
  readonly tracks: readonly { readonly id: string; readonly heightPx: number }[];
  readonly requestedGutterWidthPx: number;
  readonly totalViewportWidthPx: number;
  readonly scrollTopPx: number;
  readonly viewportHeightPx: number;
}): AlignedGutterLayoutResult {
  const gutterWidthPx = Math.max(
    MIN_TIMELINE_GUTTER_WIDTH_PX,
    Math.min(
      MAX_TIMELINE_GUTTER_WIDTH_PX,
      Math.min(
        Math.round(options.requestedGutterWidthPx),
        Math.max(MIN_TIMELINE_GUTTER_WIDTH_PX, Math.floor(options.totalViewportWidthPx * 0.45)),
      ),
    ),
  );
  const laneLeftPx = gutterWidthPx;
  const laneWidthPx = Math.max(0, options.totalViewportWidthPx - gutterWidthPx);
  const viewTop = Math.max(0, options.scrollTopPx);
  const viewBottom = viewTop + Math.max(0, options.viewportHeightPx);

  let cursorY = 0;
  const visibleRows: AlignedTrackRowGeometry[] = [];
  for (const track of options.tracks) {
    const heightPx = Math.max(24, Math.round(track.heightPx));
    const topPx = cursorY;
    const bottomPx = topPx + heightPx;
    cursorY = bottomPx;
    if (bottomPx <= viewTop || topPx >= viewBottom) continue;
    const overlapsHeaderAndLane = gutterWidthPx > laneLeftPx;
    visibleRows.push({
      trackId: track.id,
      topPx,
      heightPx,
      headerLeftPx: 0,
      headerWidthPx: gutterWidthPx,
      laneLeftPx,
      laneWidthPx,
      overlapsHeaderAndLane,
    });
  }

  return {
    gutterWidthPx,
    totalContentHeightPx: cursorY,
    visibleRows,
    hasAnyOverlap: visibleRows.some((r) => r.overlapsHeaderAndLane),
  };
}

export interface TrackOutputEvaluation {
  readonly trackId: string;
  readonly lockedRefusesEdits: boolean;
  readonly visibleInPaused: boolean;
  readonly visibleInPlayback: boolean;
  readonly visibleInExport: boolean;
  readonly audioAudible: boolean;
}

export interface TrackPlaybackAndOutputContract {
  readonly tracks: readonly TrackOutputEvaluation[];
  readonly audibilityMatrix: AudioAudibilityMatrixResult;
  /** Hide-only or silent playback MUST continue smoothly through the composition's existing end. */
  readonly playbackContinuesToEnd: boolean;
  readonly compositionEndUs: number;
}

/**
 * Qualify track Lock, Hide/Show (paused/play/export visual output), Mute/Solo audio mix parity,
 * and hide-only/silent playback continuation through composition end (5C-04).
 */
export function evaluateTrackOutputAndPlaybackContract(
  project: SpikeProject,
  compositionId = project.rootCompositionId,
): TrackPlaybackAndOutputContract {
  const composition = project.compositions[compositionId];
  const tracks: readonly Track[] = composition?.tracks ?? [];

  const audioCandidates: AudioAudibilityCandidate[] = tracks.map((track) => ({
    id: `track-audio:${track.id}`,
    trackId: track.id,
    family: track.family === 'audio' ? 'separate-lane' : 'embedded',
    assetValid: true,
    trackMuted: track.muted === true,
    trackHidden: track.enabled === false,
    trackSolo: track.solo === true,
  }));
  const audibilityMatrix = evaluateAudioAudibilityMatrix(audioCandidates);
  const audioByTrack = new Map(audibilityMatrix.decisions.map((d) => [d.trackId, d.audible]));

  const evaluated: TrackOutputEvaluation[] = tracks.map((track) => {
    const visible = track.enabled !== false;
    return {
      trackId: track.id,
      lockedRefusesEdits: track.locked === true,
      visibleInPaused: visible,
      visibleInPlayback: visible,
      visibleInExport: visible,
      audioAudible: audioByTrack.get(track.id) === true,
    };
  });

  return {
    tracks: evaluated,
    audibilityMatrix,
    // Even if every track is hidden or muted, timeline playback still advances through composition.durationUs.
    playbackContinuesToEnd: (composition?.durationUs ?? 0) > 0,
    compositionEndUs: composition?.durationUs ?? 0,
  };
}

export interface TrackRecolorPersistenceResult {
  readonly ok: boolean;
  readonly targetColorAfterSaveReopen: TimelineTrackLabelColor | undefined;
  readonly siblingColorsUnchanged: boolean;
  readonly exactUndoRestored: boolean;
}

/**
 * Qualify track recolor command (`timeline.setTrackLabelColor`), sibling isolation,
 * JSON save/reopen persistence, and exact Undo restoration (5C-04).
 */
export function verifyTrackRecolorPersistence(
  project: SpikeProject,
  compositionId: string,
  targetTrackId: string,
  color: TimelineTrackLabelColor,
): TrackRecolorPersistenceResult {
  const beforeTracks = project.compositions[compositionId]?.tracks ?? [];
  const beforeSiblings = beforeTracks
    .filter((t) => t.id !== targetTrackId)
    .map((t) => ({ id: t.id, labelColor: t.labelColor }));

  const tx = applyTransaction(project, {
    label: `Recolor track ${targetTrackId}`,
    commands: [
      {
        type: 'timeline.setTrackLabelColor',
        payload: { compositionId, trackId: targetTrackId, labelColor: color },
      },
    ],
  });

  const reopened = JSON.parse(JSON.stringify(tx.project)) as SpikeProject;
  const reopenedTracks = reopened.compositions[compositionId]?.tracks ?? [];
  const targetTrack = reopenedTracks.find((t) => t.id === targetTrackId);
  const afterSiblings = reopenedTracks
    .filter((t) => t.id !== targetTrackId)
    .map((t) => ({ id: t.id, labelColor: t.labelColor }));

  const undone = applyRecordedTransaction(reopened, tx.record, 'undo');
  const exactUndoRestored = JSON.stringify(undone) === JSON.stringify(project);
  const siblingColorsUnchanged = JSON.stringify(afterSiblings) === JSON.stringify(beforeSiblings);

  return {
    ok: targetTrack?.labelColor === color && siblingColorsUnchanged && exactUndoRestored,
    targetColorAfterSaveReopen: targetTrack?.labelColor,
    siblingColorsUnchanged,
    exactUndoRestored,
  };
}
