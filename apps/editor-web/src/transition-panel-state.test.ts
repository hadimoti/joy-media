import { describe, expect, it } from 'vitest';
import type { BrowserKeyValueStore } from '@joy-media/project-persistence';
import { emptySpikeProject, withClips } from '@joy-media/test-fixtures';
import type { AssetRecordV1, VideoClip } from '@joy-media/project-schema';
import {
  readTransitionFavorites,
  resolveTransitionHandleBounds,
  toggleTransitionFavorite,
  transitionAtJunction,
  TRANSITION_FAVORITES_KEY,
} from './transition-panel-state.js';

function memoryStore(): BrowserKeyValueStore {
  const values = new Map<string, string>();
  return {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, value),
  };
}

describe('transition panel state', () => {
  it('persists favorite ids and tolerates malformed storage', () => {
    const storage = memoryStore();
    const favorites = toggleTransitionFavorite(storage, new Set(), 'dissolve');
    expect([...readTransitionFavorites(storage)]).toEqual(['dissolve']);
    expect([...toggleTransitionFavorite(storage, favorites, 'dissolve')]).toEqual([]);
    storage.setItem(TRANSITION_FAVORITES_KEY, '{broken');
    expect([...readTransitionFavorites(storage)]).toEqual([]);
  });

  it('finds the transition attached to the selected junction', () => {
    const transition = {
      id: 'transition-1',
      trackId: 'video-1',
      leftClipId: 'left',
      rightClipId: 'right',
      type: 'dissolve',
      durationUs: 500_000,
    };
    expect(transitionAtJunction([transition], transition)).toBe(transition);
    expect(
      transitionAtJunction([transition], { ...transition, rightClipId: 'other' }),
    ).toBeUndefined();
  });

  it('evaluates transition handle bounds via shared commands authority', () => {
    const asset: AssetRecordV1 = {
      id: 'media',
      kind: 'video',
      displayName: 'Media',
      descriptor: { mimeType: 'video/mp4', durationUs: 5_000_000 },
    };
    const left: VideoClip = {
      id: 'left',
      kind: 'video',
      assetId: asset.id,
      startUs: 0,
      durationUs: 1_500_000,
      sourceInUs: 0,
    };
    const right: VideoClip = {
      id: 'right',
      kind: 'video',
      assetId: asset.id,
      startUs: 1_500_000,
      durationUs: 1_500_000,
      sourceInUs: 4_599_999,
      reversed: true,
    };
    const timeline = withClips(emptySpikeProject({ durationUs: 5_000_000 }), 'track-0', [
      left,
      right,
    ]);
    const junction = {
      trackId: 'track-0',
      leftClipId: 'left',
      rightClipId: 'right',
      boundaryUs: 1_500_000,
    };
    const ok = resolveTransitionHandleBounds({
      timeline,
      compositionId: 'root',
      junction,
      requestedDurationUs: 400_000,
      assets: { [asset.id]: asset },
    });
    expect(ok.ok).toBe(true);
    expect(ok.maxFeasibleDurationUs).toBe(400_000);
    const over = resolveTransitionHandleBounds({
      timeline,
      compositionId: 'root',
      junction,
      requestedDurationUs: 400_001,
      assets: { [asset.id]: asset },
    });
    expect(over.ok).toBe(false);
    expect(over.maxFeasibleDurationUs).toBe(400_000);
  });
});
