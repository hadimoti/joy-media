import { describe, expect, it } from 'vitest';
import {
  activeVideoClipAt,
  nextVideoClipAtOrAfter,
  playbackStartAtOrAfter,
  playbackTargetAfterClip,
  type PlaybackClip,
  type PlaybackProject,
} from './timeline-playback.js';

/**
 * Regression guards for the playback issue: the whole timeline must keep
 * playing across clip boundaries and gaps, not stop after the first clip.
 */

function clip(id: string, kind = 'video', startUs = 0, durationUs = 1_000_000) {
  return { kind, id, startUs, durationUs };
}

function project(
  tracks: Array<{ id: string; enabled?: boolean; clips: PlaybackClip[] }>,
): PlaybackProject {
  return {
    rootCompositionId: 'root',
    compositions: {
      root: {
        id: 'root',
        durationUs: 30_000_000,
        tracks,
      },
    },
  };
}

describe('nextVideoClipAtOrAfter (gap-tolerant playback advance)', () => {
  it('skips a gap and returns the next clip after a clip boundary', () => {
    const p = project([
      {
        id: 'V1',
        clips: [
          clip('a', 'video', 0, 5_000_000),
          clip('b', 'video', 7_000_000, 3_000_000), // 2s gap after clip a
        ],
      },
    ]);

    // At end of clip a (5s) there is a gap until 7s — must advance to clip b.
    const next = nextVideoClipAtOrAfter(p, 5_000_000);
    expect(next?.id).toBe('b');
  });

  it('returns the next contiguously-touching clip at the exact boundary', () => {
    const p = project([
      {
        id: 'V1',
        clips: [
          clip('a', 'video', 0, 5_000_000),
          clip('b', 'video', 5_000_000, 5_000_000), // touches exactly
        ],
      },
    ]);

    expect(nextVideoClipAtOrAfter(p, 5_000_000)?.id).toBe('b');
  });

  it('does not stop at a clip end when a later video clip exists', () => {
    const p = project([
      { id: 'V1', clips: [clip('only', 'video', 0, 5_000_000)] },
      { id: 'V2', clips: [clip('later', 'video', 6_000_000, 4_000_000)] },
    ]);

    expect(nextVideoClipAtOrAfter(p, 5_000_000)?.id).toBe('later');
  });

  it('returns undefined only when nothing plays at/after the time', () => {
    const p = project([{ id: 'V1', clips: [clip('a', 'video', 0, 5_000_000)] }]);
    expect(nextVideoClipAtOrAfter(p, 5_000_000)).toBeUndefined();
  });

  it('ignores non-video clips when choosing the next clip', () => {
    const p = project([
      {
        id: 'V1',
        clips: [
          clip('a', 'video', 0, 5_000_000),
          clip('caption', 'caption', 6_000_000, 2_000_000),
          clip('b', 'video', 7_000_000, 3_000_000),
        ],
      },
    ]);

    expect(nextVideoClipAtOrAfter(p, 5_000_000)?.id).toBe('b');
  });
});

describe('activeVideoClipAt', () => {
  it('does not use a disabled track as the active or next picture', () => {
    const p = project([
      { id: 'hidden', enabled: false, clips: [clip('top', 'video', 0, 9_000_000)] },
      { id: 'bottom', enabled: true, clips: [clip('base', 'video', 3_000_000, 3_000_000)] },
    ]);
    expect(activeVideoClipAt(p, 0)).toBeUndefined();
    expect(activeVideoClipAt(p, 4_000_000)?.id).toBe('base');
    expect(nextVideoClipAtOrAfter(p, 0)?.id).toBe('base');
    expect(playbackStartAtOrAfter(p, 0)).toBe(3_000_000);
  });

  it('returns the clip covering the playhead', () => {
    const p = project([{ id: 'V1', clips: [clip('a', 'video', 0, 5_000_000)] }]);
    expect(activeVideoClipAt(p, 2_000_000)?.id).toBe('a');
    expect(activeVideoClipAt(p, 5_000_000)).toBeUndefined(); // not past its end
  });
});

describe('playbackStartAtOrAfter', () => {
  it('moves a playhead in a gap to the next video clip', () => {
    const p = project([
      { id: 'V1', clips: [clip('a', 'video', 0, 2_000_000), clip('b', 'video', 5_000_000)] },
    ]);
    expect(playbackStartAtOrAfter(p, 3_000_000)).toBe(5_000_000);
  });

  it('wraps an end-of-timeline playhead to the first clip', () => {
    const p = project([{ id: 'V1', clips: [clip('a', 'video', 0, 2_000_000)] }]);
    expect(playbackStartAtOrAfter(p, 30_000_000)).toBe(0);
  });

  it('preserves an in-clip playhead', () => {
    const p = project([{ id: 'V1', clips: [clip('a', 'video', 0, 2_000_000)] }]);
    expect(playbackStartAtOrAfter(p, 1_000_000)).toBe(1_000_000);
  });
});

describe('playbackTargetAfterClip', () => {
  it('advances across a gap and through a contiguous boundary', () => {
    const p = project([
      {
        id: 'V1',
        clips: [
          clip('a', 'video', 0, 2_000_000),
          clip('b', 'video', 2_000_000, 2_000_000),
          clip('c', 'video', 7_000_000, 1_000_000),
        ],
      },
    ]);
    expect(playbackTargetAfterClip(p, 2_000_000)).toBe(2_000_000);
    expect(playbackTargetAfterClip(p, 4_000_000)).toBe(7_000_000);
  });

  it('loops the last clip to the real first-video start', () => {
    const p = project([
      {
        id: 'V1',
        clips: [clip('first', 'video', 2_000_000), clip('last', 'video', 8_000_000)],
      },
    ]);
    expect(playbackTargetAfterClip(p, 9_000_000)).toBe(2_000_000);
  });

  it('returns undefined for a timeline without video', () => {
    const p = project([{ id: 'A1', clips: [clip('audio', 'audio', 0, 1_000_000)] }]);
    expect(playbackTargetAfterClip(p, 1_000_000)).toBeUndefined();
  });
});
