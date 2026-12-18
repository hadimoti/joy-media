import { describe, expect, it } from 'vitest';
import { emptySpikeProject, makeVideoClip } from '@joy-media/test-fixtures';
import { applyCommand } from '@joy-media/commands';
import {
  computeAlignedTrackGutterLayout,
  evaluateTrackOutputAndPlaybackContract,
  verifyTrackRecolorPersistence,
} from './timeline-gutter-contract.js';

describe('shared gutter geometry, track output & recolor persistence (5C-04)', () => {
  it('keeps virtualized headers and lanes aligned with zero overlap across gutter resize and scroll', () => {
    const tracks = Array.from({ length: 40 }, (_, i) => ({
      id: `track-${i}`,
      heightPx: i % 2 === 0 ? 56 : 44,
    }));
    const layout = computeAlignedTrackGutterLayout({
      tracks,
      requestedGutterWidthPx: 220,
      totalViewportWidthPx: 1200,
      scrollTopPx: 500,
      viewportHeightPx: 300,
    });
    expect(layout.gutterWidthPx).toBe(220);
    expect(layout.hasAnyOverlap).toBe(false);
    expect(layout.visibleRows.length).toBeGreaterThan(0);
    expect(layout.visibleRows.length).toBeLessThan(40);
    for (const row of layout.visibleRows) {
      expect(row.headerLeftPx + row.headerWidthPx).toBe(row.laneLeftPx);
      expect(row.overlapsHeaderAndLane).toBe(false);
    }
  });

  it('enforces lock edit refusal, hide/show paused/play/export parity, mute/solo mix, and hide-only playback continuation', () => {
    const base = emptySpikeProject({ trackCount: 3, durationUs: 6_000_000 });
    const rootComp = base.compositions.root!;
    const project = {
      ...base,
      compositions: {
        root: {
          ...rootComp,
          tracks: [
            {
              ...rootComp.tracks[0]!,
              id: 'v-locked',
              locked: true,
              clips: [makeVideoClip('c1', 0, 2_000_000)],
            },
            { ...rootComp.tracks[1]!, id: 'v-hidden', enabled: false, clips: [] },
            {
              ...rootComp.tracks[2]!,
              id: 'a-solo',
              family: 'audio' as const,
              solo: true,
              clips: [],
            },
          ],
        },
      },
    };

    // Locked track refuses real edits.
    expect(() =>
      applyCommand(project, {
        type: 'timeline.insertClip',
        payload: {
          compositionId: 'root',
          trackId: 'v-locked',
          clip: makeVideoClip('c2', 2_000_000, 1_000_000),
          requireUnlocked: true,
        },
      }),
    ).toThrow(expect.objectContaining({ code: 'COMMAND_VALIDATION_TRACK_LOCKED' }));

    const contract = evaluateTrackOutputAndPlaybackContract(project);
    const byId = Object.fromEntries(contract.tracks.map((t) => [t.trackId, t]));
    expect(byId['v-locked']!.lockedRefusesEdits).toBe(true);
    expect(byId['v-hidden']).toMatchObject({
      visibleInPaused: false,
      visibleInPlayback: false,
      visibleInExport: false,
      audioAudible: false,
    });
    expect(byId['a-solo']!.audioAudible).toBe(true);
    expect(byId['v-locked']!.audioAudible).toBe(false); // suppressed by a-solo!
    expect(contract.playbackContinuesToEnd).toBe(true);
    expect(contract.compositionEndUs).toBe(6_000_000);
  });

  it('recolors one track without affecting sibling tracks and survives save, reopen, and exact Undo', () => {
    const project = emptySpikeProject({ trackCount: 2, durationUs: 5_000_000 });
    const result = verifyTrackRecolorPersistence(project, 'root', 'track-0', 'cerulean');
    expect(result).toEqual({
      ok: true,
      targetColorAfterSaveReopen: 'cerulean',
      siblingColorsUnchanged: true,
      exactUndoRestored: true,
    });
  });
});
