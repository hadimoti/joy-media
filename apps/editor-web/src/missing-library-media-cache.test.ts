import { describe, expect, it } from 'vitest';
import { MissingLibraryMediaCache, libraryMediaSourceKey } from './missing-library-media-cache.js';

describe('missing library media cache', () => {
  it('retains failures across refreshes until explicit retry and expires transient errors', () => {
    const cache = new MissingLibraryMediaCache({ maxEntries: 4, ttlMs: 1_000 });
    cache.recordFailure('source-a', undefined, 100);
    expect(cache.get('source-a', 200)).toEqual({ attempts: 1, failedAt: 100, nextRetryAt: 600 });
    expect(cache.get('source-a', 30_100)).toBeUndefined();

    cache.recordFailure('source-a', undefined, 30_200);
    expect(cache.get('source-a', 30_201)?.attempts).toBe(1);
    cache.clear('source-a');
    expect(cache.get('source-a', 1_202)).toBeUndefined();
  });

  it('bounds retained missing-file entries with least-recently-used eviction', () => {
    const cache = new MissingLibraryMediaCache({ maxEntries: 2, ttlMs: 5_000 });
    cache.recordFailure('a', 1);
    cache.recordFailure('b', 2);
    cache.get('a', 3);
    cache.recordFailure('c', 4);
    expect(cache.get('a', 5)).toBeDefined();
    expect(cache.get('b', 5)).toBeUndefined();
    expect(cache.get('c', 5)).toBeDefined();
  });

  it('coalesces failures from cards sharing one library attempt and schedules one retry', () => {
    const cache = new MissingLibraryMediaCache({ maxEntries: 4, ttlMs: 5_000 });
    const firstAttempt = cache.beginLibraryAttempt('same-source', 100);
    const parallelAttempt = cache.beginLibraryAttempt('same-source', 120);
    expect(parallelAttempt).toBe(firstAttempt);
    cache.recordFailure('same-source', firstAttempt, 200);
    cache.recordFailure('same-source', firstAttempt, 210);
    expect(cache.get('same-source', 220)?.attempts).toBe(1);
    expect(cache.canTryLibrary('same-source', 699)).toBe(false);
    expect(cache.canTryLibrary('same-source', 700)).toBe(true);
    expect(cache.beginLibraryAttempt('same-source', 700)).not.toBe(firstAttempt);
  });

  it('separates library roots and changed source metadata without exposing paths in UI keys', () => {
    const cache = new MissingLibraryMediaCache();
    const asset = {
      id: 'joylib-old',
      projectId: 'project-1',
      kind: 'image' as const,
      sha256: 'a'.repeat(64),
      bytes: 100,
      relativePath: 'images/old.png',
      descriptor: { mimeType: 'image/png' },
    };
    const original = libraryMediaSourceKey(asset, 'D:/library');
    const stableUrlVersion = cache.urlVersion(original);
    expect(cache.urlVersion(original)).toBe(stableUrlVersion);
    expect(cache.bumpUrlVersion(original)).not.toBe(stableUrlVersion);
    expect(libraryMediaSourceKey(asset, 'E:/library')).not.toBe(original);
    expect(
      libraryMediaSourceKey(
        { ...asset, id: 'joylib-new', sha256: 'b'.repeat(64), relativePath: 'images/new.png' },
        'D:/library',
      ),
    ).not.toBe(original);
  });
});
