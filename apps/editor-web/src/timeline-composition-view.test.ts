import { describe, expect, it } from 'vitest';
import {
  emptySpikeProject,
  makeCompositionClip,
  makeVideoClip,
  withClips,
} from '@joy-media/test-fixtures';
import {
  timelineCompositionView,
  preferredInstanceVideoClip,
  timelineViewLocalTime,
  timelineViewRootTime,
  timelineViewPlayableLocalTime,
  timelineViewContainsNavigationTime,
  timelineViewPlayableClipSeek,
} from './timeline-composition-view.js';

describe('timelineCompositionView', () => {
  it('maps a compound child timeline to and from root coordinates', () => {
    const childBase = emptySpikeProject({ durationUs: 4_000_000 });
    const child = withClips(
      {
        ...childBase,
        rootCompositionId: 'child',
        compositions: { child: { ...childBase.compositions.root!, id: 'child' } },
      },
      'track-0',
      [makeVideoClip('inside', 0, 4_000_000)],
    ).compositions.child!;
    const root = withClips(emptySpikeProject({ durationUs: 12_000_000 }), 'track-0', [
      makeCompositionClip('compound', 5_000_000, 4_000_000, 'child'),
    ]);
    const project = { ...root, compositions: { ...root.compositions, child } };

    const view = timelineCompositionView(project, 'child');
    expect(view?.rootOffsetUs).toBe(5_000_000);
    expect(view?.path).toEqual(['root', 'child']);
    expect(timelineViewLocalTime(view!, 6_250_000)).toBe(1_250_000);
    expect(timelineViewRootTime(view!, 1_250_000)).toBe(6_250_000);
  });

  it('maps partially trimmed clips only to their playable root span and rejects unreachable cards', () => {
    const childBase = emptySpikeProject({ durationUs: 8_000_000 });
    const child = { ...childBase.compositions.root!, id: 'child' };
    const root = withClips(emptySpikeProject({ durationUs: 12_000_000 }), 'track-0', [
      {
        ...makeCompositionClip('trimmed', 1_000_000, 4_000_000, 'child'),
        childOffsetUs: 3_000_000,
      },
    ]);
    const view = timelineCompositionView(
      { ...root, compositions: { ...root.compositions, child } },
      'child',
    )!;
    expect(view.rootOffsetUs).toBe(-2_000_000);
    expect([view.playableRootStartUs, view.playableRootEndUs]).toEqual([1_000_000, 5_000_000]);
    expect(timelineViewPlayableClipSeek(view, 0, 4_000_000)).toBe(1_000_000);
    expect(timelineViewPlayableClipSeek(view, 0, 3_000_000)).toBeUndefined();
    expect(timelineViewPlayableClipSeek(view, 7_000_000, 1_000_000)).toBeUndefined();
    expect(timelineViewPlayableLocalTime(view, 0)).toBeUndefined();
    expect(timelineViewPlayableLocalTime(view, 1_000_000)).toBe(3_000_000);
    expect(timelineViewPlayableLocalTime(view, 5_000_000)).toBeUndefined();
  });

  it('intersects trims across every nested instance and never maps a pre-instance playhead to a shot', () => {
    const childBase = emptySpikeProject({ durationUs: 10_000_000 });
    const leaf = { ...childBase.compositions.root!, id: 'leaf' };
    const child = withClips(
      {
        ...childBase,
        rootCompositionId: 'child',
        compositions: { child: { ...childBase.compositions.root!, id: 'child' } },
      },
      'track-0',
      [{ ...makeCompositionClip('inner', 2_000_000, 6_000_000, 'leaf'), childOffsetUs: 1_000_000 }],
    ).compositions.child!;
    const root = withClips(emptySpikeProject({ durationUs: 12_000_000 }), 'track-0', [
      { ...makeCompositionClip('outer', 5_000_000, 3_000_000, 'child'), childOffsetUs: 4_000_000 },
    ]);
    const project = { ...root, compositions: { ...root.compositions, child, leaf } };
    const view = timelineCompositionView(project, 'leaf')!;
    expect(view.rootOffsetUs).toBe(2_000_000);
    expect([view.playableRootStartUs, view.playableRootEndUs]).toEqual([5_000_000, 8_000_000]);
    expect(timelineViewPlayableClipSeek(view, 0, 4_000_000)).toBe(5_000_000);
    expect(timelineViewPlayableLocalTime(view, 1_000_000)).toBeUndefined();
    expect(timelineViewPlayableLocalTime(view, 5_000_000)).toBe(3_000_000);
  });

  it('resolves the exact split instance, not the first instance of the same composition', () => {
    const childBase = emptySpikeProject({ durationUs: 4_000_000 });
    const child = { ...childBase.compositions.root!, id: 'child' };
    const root = withClips(emptySpikeProject({ durationUs: 8_000_000 }), 'track-0', [
      makeCompositionClip('left', 1_000_000, 2_000_000, 'child'),
      { ...makeCompositionClip('right', 3_000_000, 2_000_000, 'child'), childOffsetUs: 2_000_000 },
    ]);
    const project = { ...root, compositions: { ...root.compositions, child } };
    const left = timelineCompositionView(project, 'child', ['left'])!;
    const right = timelineCompositionView(project, 'child', ['right'])!;
    expect(left.instancePath).toEqual(['left']);
    expect(right.instancePath).toEqual(['right']);
    expect(timelineViewPlayableClipSeek(left, 2_500_000, 500_000)).toBeUndefined();
    expect(timelineViewPlayableClipSeek(right, 2_500_000, 500_000)).toBe(3_500_000);
    expect(timelineCompositionView(project, 'child', ['missing'])).toBeUndefined();
  });

  it('prefers the selected leaf of the exact overlapping instance, even with the same leaf ID', () => {
    const left = { id: 'leaf', compositionPath: ['left', 'leaf'], sourceInUs: 1_000_000 };
    const right = { id: 'leaf', compositionPath: ['right', 'leaf'], sourceInUs: 4_000_000 };
    const other = { id: 'other', compositionPath: ['other'], sourceInUs: 0 };
    const active = [left, right, other];
    expect(preferredInstanceVideoClip(active, ['leaf'], ['right'])).toBe(right);
    expect(preferredInstanceVideoClip(active, ['leaf'], ['left'])).toBe(left);
    expect(preferredInstanceVideoClip(active, ['right'], [])).toBe(right);
    expect(preferredInstanceVideoClip(active, ['other'], [])).toBe(other);
    expect(preferredInstanceVideoClip(active, [], ['right'])).toBe(left);
    expect(preferredInstanceVideoClip([], ['leaf'], ['right'])).toBeUndefined();
  });
  it('preserves an exact parent endpoint during Back while keeping board range half-open', () => {
    const project = emptySpikeProject({ durationUs: 6_000_000 });
    const root = timelineCompositionView(project, project.rootCompositionId, [])!;
    expect(timelineViewContainsNavigationTime(root, 6_000_000)).toBe(true);
    expect(timelineViewPlayableLocalTime(root, 6_000_000)).toBeUndefined();
    expect(timelineViewContainsNavigationTime(root, 6_000_001)).toBe(false);
    const fractionalRootTime = 2_000_000 + 1_000_001 / 1.5;
    expect(Number.isInteger(fractionalRootTime)).toBe(false);
    expect(timelineViewContainsNavigationTime(root, fractionalRootTime)).toBe(true);
    expect(timelineViewPlayableLocalTime(root, fractionalRootTime)).toBe(fractionalRootTime);
    expect(timelineViewContainsNavigationTime(root, 5_999_999.75)).toBe(true);
    expect(timelineViewPlayableLocalTime(root, 5_999_999.75)).toBe(5_999_999.75);
    expect(timelineViewContainsNavigationTime(root, Infinity)).toBe(false);
    expect(timelineViewPlayableLocalTime(root, NaN)).toBeUndefined();
  });
  it('uses effective composition duration rather than a stale declared duration', () => {
    const childBase = emptySpikeProject({ durationUs: 1_000_000 });
    const child = withClips(
      {
        ...childBase,
        rootCompositionId: 'child',
        compositions: { child: { ...childBase.compositions.root!, id: 'child' } },
      },
      'track-0',
      [makeVideoClip('inside', 0, 4_000_000)],
    ).compositions.child!;
    const root = withClips(emptySpikeProject({ durationUs: 10_000_000 }), 'track-0', [
      makeCompositionClip('compound', 2_000_000, 4_000_000, 'child'),
    ]);
    const project = { ...root, compositions: { ...root.compositions, child } };
    const view = timelineCompositionView(project, 'child')!;

    expect(timelineViewLocalTime(view, 5_500_000)).toBe(3_500_000);
  });
});
