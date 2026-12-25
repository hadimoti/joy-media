import { describe, expect, it } from 'vitest';
import type { Track } from '@joy-media/project-schema';
import {
  canPlaceTimelineElement,
  buildTimelineTrackReorderTransaction,
  nextProfessionalTrackId,
  professionalTrackCode,
  professionalTrackLabel,
  sortTracksForTimelineDisplay,
  timelineTrackFamily,
} from './timeline-track-family.js';

const track = (id: string, order: number, family?: 'visual' | 'audio'): Track => ({
  id,
  kind: 'video',
  ...(family === undefined ? {} : { family }),
  order,
  enabled: true,
  clips: [],
});

describe('professional timeline track families', () => {
  it('keeps visual tracks above audio and maps top visual rows to highest order', () => {
    expect(
      sortTracksForTimelineDisplay([
        track('A1', 4, 'audio'),
        track('V1', 1, 'visual'),
        track('V2', 3, 'visual'),
      ]).map((item) => item.id),
    ).toEqual(['V2', 'V1', 'A1']);
  });

  it('permits every visual element on a visual layer and only audio on audio', () => {
    const visual = track('V1', 0, 'visual');
    const audio = track('A1', 1, 'audio');
    expect(canPlaceTimelineElement('text', visual)).toBe(true);
    expect(canPlaceTimelineElement('audio', visual)).toBe(false);
    expect(canPlaceTimelineElement('audio', audio)).toBe(true);
    expect(canPlaceTimelineElement('scene3d', audio)).toBe(false);
  });

  it('recognises legacy all-audio rows without using their human name', () => {
    const legacy = {
      ...track('legacy', 0),
      clips: [
        {
          id: 'voice-1',
          kind: 'video' as const,
          assetId: 'asset.wav',
          startUs: 0,
          durationUs: 1,
          sourceInUs: 0,
        },
      ],
    };
    expect(timelineTrackFamily(legacy)).toBe('audio');
    expect(professionalTrackCode('visual', 2)).toBe('V2');
    expect(professionalTrackCode('audio', 2)).toBe('A2');
  });

  it('does not reuse a durable family ID after a row was deleted', () => {
    expect(nextProfessionalTrackId([track('V2', 0, 'visual')], 'visual')).toBe('V3');
    expect(nextProfessionalTrackId([track('A1', 0, 'audio')], 'audio')).toBe('A2');
  });

  it('reserves IDs when two add actions use the same immutable render snapshot', () => {
    const tracks = [track('V2', 0, 'visual')];
    expect(nextProfessionalTrackId(tracks, 'visual')).toBe('V3');
    expect(nextProfessionalTrackId(tracks, 'visual')).toBe('V4');
    expect(nextProfessionalTrackId(tracks, 'audio')).toBe('A1');
  });

  it('reorders an entire visual stack atomically without crossing into audio', () => {
    const tracks = [
      track('V-bottom', 0, 'visual'),
      track('V-top', 1, 'visual'),
      track('A1', 2, 'audio'),
    ];
    expect(
      buildTimelineTrackReorderTransaction({
        compositionId: 'root',
        tracks,
        sourceTrackId: 'V-bottom',
        targetTrackId: 'V-top',
      }),
    ).toMatchObject({
      label: 'Reorder visual layers',
      commands: [
        {
          type: 'timeline.reorderTracks',
          payload: {
            orders: [
              { trackId: 'V-bottom', newOrder: 2 },
              { trackId: 'V-top', newOrder: 1 },
              { trackId: 'A1', newOrder: 0 },
            ],
          },
        },
      ],
    });
    expect(
      buildTimelineTrackReorderTransaction({
        compositionId: 'root',
        tracks,
        sourceTrackId: 'V-bottom',
        targetTrackId: 'A1',
      }),
    ).toBeUndefined();
  });

  it('reorders audio tracks atomically while keeping visual tracks at higher composition-wide order (BUG-P14-JC-08 ascending audio order)', () => {
    const tracks = [track('V1', 2, 'visual'), track('A1', 0, 'audio'), track('A2', 1, 'audio')];
    expect(
      sortTracksForTimelineDisplay(tracks).map((item) => item.id),
    ).toEqual(['V1', 'A1', 'A2']);
    expect(
      buildTimelineTrackReorderTransaction({
        compositionId: 'root',
        tracks,
        sourceTrackId: 'A2',
        targetTrackId: 'A1',
      }),
    ).toMatchObject({
      label: 'Reorder audio layers',
      commands: [
        {
          type: 'timeline.reorderTracks',
          payload: {
            orders: [
              { trackId: 'V1', newOrder: 2 },
              { trackId: 'A2', newOrder: 0 },
              { trackId: 'A1', newOrder: 1 },
            ],
          },
        },
      ],
    });
  });

  it('labels a row bottom-up matching TimelinePanel display order, never by its id (Inspector, T-D16 / V122-01)', () => {
    const tracks = [
      track('track-0', 0, 'visual'),
      { ...track('track-1', 1, 'visual'), name: 'B-roll' },
      track('track-2', 2, 'visual'),
      track('track-3', 3, 'audio'),
    ];
    // Visual tracks count bottom-up (matching buildStableTimelineTrackDisplay):
    // order 0 = V1, order 1 = V2 (custom name B-roll), order 2 = V3; audio counts top-down (A1).
    expect(professionalTrackLabel(tracks, 'track-0')).toBe('V1');
    expect(professionalTrackLabel(tracks, 'track-1')).toBe('B-roll');
    expect(professionalTrackLabel(tracks, 'track-2')).toBe('V3');
    expect(professionalTrackLabel(tracks, 'track-3')).toBe('A1');
    expect(professionalTrackLabel(tracks, 'missing')).toBeUndefined();
  });

  it('ignores stale auto-generated default names like "Audio 2" or "Visual 1" when reordered to A1/V1 (BUG-10 / V122-01 / BUG-P14-JC-08)', () => {
    const tracks = [
      { ...track('Vtop', 3, 'visual'), name: 'Visual 1' },
      { ...track('Vmid', 2, 'visual'), name: 'Visual 2' },
      { ...track('A2', 0, 'audio'), name: 'Audio 2' },
      { ...track('A1', 1, 'audio'), name: 'Audio 1' },
    ];
    expect(professionalTrackLabel(tracks, 'Vmid')).toBe('V1');
    expect(professionalTrackLabel(tracks, 'Vtop')).toBe('V2');
    expect(professionalTrackLabel(tracks, 'A2')).toBe('A1');
    expect(professionalTrackLabel(tracks, 'A1')).toBe('A2');
  });

  it('strips conflicting leading lane prefixes like "V3 - Mode B Cards" and "A2 - Foley" (BUG-P11-JC-10)', () => {
    const tracks = [
      { ...track('track-v3', 2, 'visual'), name: 'V3 - Mode B Cards' },
      { ...track('track-v1', 1, 'visual'), name: 'Visual 1' },
      { ...track('track-a2', 0, 'audio'), name: 'A2 - Foley' },
    ];
    expect(professionalTrackLabel(tracks, 'track-v3')).toBe('Mode B Cards');
    expect(professionalTrackLabel(tracks, 'track-v1')).toBe('V1');
    expect(professionalTrackLabel(tracks, 'track-a2')).toBe('Foley');
  });
});
