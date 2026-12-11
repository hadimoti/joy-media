import { describe, expect, it, vi } from 'vitest';
import {
  emptySpikeProject,
  makeCompositionClip,
  makeVideoClip,
  withClips,
} from '@joy-media/test-fixtures';
import type { SpikeProject } from '@joy-media/project-schema';
import {
  filterMissingExportOccurrences,
  missingExportClips,
  missingExportOccurrenceKeys,
  transitionsWithoutMissingClips,
} from './export-missing-media.js';
import {
  assertLegacyExportOccurrencesUnambiguous,
  exportOccurrenceKey,
  indexExportOccurrences,
} from './export-occurrences.js';
import { preflightExportClipSources, preflightExportOccurrenceSources } from './export-preload.js';
import { MediaUnavailableError } from './media-unavailable-error.js';
import { activePreparedExportClipsAt } from './export-media-readiness.js';
import { flattenRootTimelineVideoClips } from './timeline-nested-playback.js';

function repeatedNestedProject(): SpikeProject {
  const base = emptySpikeProject({ durationUs: 20_000_000 });
  const child = withClips(
    {
      ...base,
      rootCompositionId: 'child',
      compositions: {
        child: { ...base.compositions.root!, id: 'child', durationUs: 10_000_000 },
      },
    },
    'track-0',
    [makeVideoClip('left', 0, 5_000_000), makeVideoClip('right', 5_000_000, 5_000_000)],
  ).compositions.child!;
  const root = withClips(base, 'track-0', [
    makeCompositionClip('first', 0, 10_000_000, 'child'),
    makeCompositionClip('second', 10_000_000, 10_000_000, 'child'),
  ]);
  return { ...root, compositions: { ...root.compositions, child } };
}

describe('export occurrence binding prerequisite', () => {
  it('binds nested duplicate leaf sources to their full occurrence paths and revision', async () => {
    const project = repeatedNestedProject();
    const middle = withClips(
      {
        ...project,
        rootCompositionId: 'middle',
        compositions: {
          middle: { ...project.compositions.root!, id: 'middle' },
        },
      },
      'track-0',
      [makeCompositionClip('inner', 0, 10_000_000, 'child')],
    ).compositions.middle!;
    const root = withClips(project, 'track-0', [
      makeCompositionClip('outer-a', 0, 10_000_000, 'middle'),
      makeCompositionClip('outer-b', 10_000_000, 10_000_000, 'middle'),
    ]);
    const clips = flattenRootTimelineVideoClips({
      ...root,
      compositions: { ...root.compositions, middle },
    }).filter((clip) => clip.id === 'left');
    const sources = clips.map((clip, i) => ({
      clipId: clip.id,
      compositionPath: clip.compositionPath,
      visualAssetId: `visual-${i}`,
      audioAssetId: `audio-${i}`,
    }));
    const resolve = vi.fn(async (assetId: string) => `resolved:${assetId}`);
    const prepared = await preflightExportOccurrenceSources(sources, 'revision-a', resolve);
    expect(prepared.size).toBe(2);
    expect(prepared.get(exportOccurrenceKey(['outer-a', 'inner', 'left'], 'revision-a'))).toEqual({
      visualSource: 'resolved:visual-0',
      audioSource: 'resolved:audio-0',
    });
    expect(prepared.get(exportOccurrenceKey(['outer-b', 'inner', 'left'], 'revision-a'))).toEqual({
      visualSource: 'resolved:visual-1',
      audioSource: 'resolved:audio-1',
    });
    expect(prepared.has(exportOccurrenceKey(['outer-a', 'inner', 'left'], 'revision-b'))).toBe(
      false,
    );
    expect(resolve).toHaveBeenCalledTimes(4);
    expect(() =>
      assertLegacyExportOccurrencesUnambiguous(indexExportOccurrences(clips, 'revision-a')),
    ).toThrow(/ambiguous/i);
  });

  it('rejects a duplicate full path before source resolution, while accepting separator-bearing paths', async () => {
    const resolve = vi.fn(async (id: string) => id);
    const first = { clipId: 'leaf', compositionPath: ['a/b', 'leaf'], visualAssetId: 'one' };
    await expect(
      preflightExportOccurrenceSources([first, { ...first, visualAssetId: 'two' }], 'rev', resolve),
    ).rejects.toThrow(/ambiguous/i);
    expect(resolve).not.toHaveBeenCalled();
    const prepared = await preflightExportOccurrenceSources(
      [first, { clipId: 'b/leaf', compositionPath: ['a', 'b/leaf'], visualAssetId: 'two' }],
      'rev',
      resolve,
    );
    expect(prepared.get(exportOccurrenceKey(first.compositionPath, 'rev'))?.visualSource).toBe(
      'one',
    );
    expect(prepared.get(exportOccurrenceKey(['a', 'b/leaf'], 'rev'))?.visualSource).toBe('two');
  });

  it('preserves missing-source reporting and ordinary transition selection', async () => {
    const clips = [
      { clipId: 'left', compositionPath: ['left'], visualAssetId: 'left-asset' },
      { clipId: 'right', compositionPath: ['right'], visualAssetId: 'right-asset' },
    ];
    const prepared = await preflightExportOccurrenceSources(clips, 'rev', async (id) => id);
    expect(prepared.get(exportOccurrenceKey(['left'], 'rev'))).toEqual({
      visualSource: 'left-asset',
      audioSource: 'left-asset',
    });
    await expect(
      preflightExportOccurrenceSources(clips, 'rev', async (id) => {
        if (id === 'right-asset') throw new MediaUnavailableError('missing');
        return id;
      }),
    ).rejects.toThrow(/missing media.*right/i);
    const transition = {
      id: 'transition',
      trackId: 'track-0',
      leftClipId: 'left',
      rightClipId: 'right',
      type: 'fade' as const,
      durationUs: 500_000,
    };
    expect(transitionsWithoutMissingClips([transition], new Set())).toEqual([transition]);
    expect(transitionsWithoutMissingClips([transition], new Set(['right']))).toEqual([]);
  });

  it('indexes repeated transition partners by complete path and saved revision', () => {
    const clips = flattenRootTimelineVideoClips(repeatedNestedProject());
    const first = indexExportOccurrences(clips, 'revision-a');
    expect(first.size).toBe(4);
    expect([...first.values()].map((clip) => clip.compositionPath)).toEqual([
      ['first', 'left'],
      ['first', 'right'],
      ['second', 'left'],
      ['second', 'right'],
    ]);
    expect([...indexExportOccurrences(clips, 'revision-b').keys()]).not.toEqual([...first.keys()]);
    // Legacy transition and media consumers accept only left/right clip IDs.
    expect(() => assertLegacyExportOccurrencesUnambiguous(first)).toThrow(/ambiguous.*left/i);
  });

  it('keeps the legacy refusal independent of the missing-media list', () => {
    const clips = flattenRootTimelineVideoClips(repeatedNestedProject());
    expect(missingExportClips(repeatedNestedProject(), [])).toEqual([]);
    expect(() =>
      assertLegacyExportOccurrencesUnambiguous(indexExportOccurrences(clips, 'rev')),
    ).toThrow(/ambiguous/i);
  });

  it('tracks and filters one unavailable nested occurrence at its own root range and revision', () => {
    const project = repeatedNestedProject();
    const middle = withClips(
      {
        ...project,
        rootCompositionId: 'middle',
        compositions: {
          middle: { ...project.compositions.root!, id: 'middle' },
        },
      },
      'track-0',
      [makeCompositionClip('inner/part', 0, 10_000_000, 'child')],
    ).compositions.middle!;
    const root = withClips(project, 'track-0', [
      makeCompositionClip('outer/a', 0, 10_000_000, 'middle'),
      makeCompositionClip('outer', 10_000_000, 10_000_000, 'middle'),
    ]);
    const nested = { ...root, compositions: { ...root.compositions, middle } };
    const projected = flattenRootTimelineVideoClips(nested);
    const first = projected.find((clip) => clip.id === 'left' && clip.startUs === 0)!;
    const second = projected.find((clip) => clip.id === 'left' && clip.startUs === 10_000_000)!;
    const missing = {
      assetId: first.assetId,
      record: {
        id: first.assetId,
        kind: 'video' as const,
        displayName: 'synthetic.mp4',
        sha256: 'a'.repeat(64),
        bytes: 4,
        descriptor: { mimeType: 'video/mp4' },
      },
    };
    const firstKey = exportOccurrenceKey(first.compositionPath, 'revision-a');
    const secondKey = exportOccurrenceKey(second.compositionPath, 'revision-a');
    const unavailable = missingExportClips(nested, [], {}, undefined, {
      ownerRevision: 'revision-a',
      missingByOccurrence: new Map([[firstKey, [missing]]]),
    });
    expect(unavailable).toMatchObject([
      {
        clipId: 'left',
        compositionPath: ['outer/a', 'inner/part', 'left'],
        occurrenceKey: firstKey,
        startUs: 0,
        endUs: 5_000_000,
        missingVisualSource: true,
        missingAudioSource: true,
      },
    ]);
    const missingKeys = missingExportOccurrenceKeys(unavailable, 'visual');
    expect(missingKeys.has(secondKey)).toBe(false);
    expect(filterMissingExportOccurrences([first, second], missingKeys, 'revision-a')).toEqual([
      second,
    ]);
    const available = filterMissingExportOccurrences([first, second], missingKeys, 'revision-a');
    const prepared = new Map([[secondKey, { stillFrame: {} }]]);
    const occurrenceKey = (clip: typeof second) =>
      exportOccurrenceKey(clip.compositionPath, 'revision-a');
    expect(
      activePreparedExportClipsAt(available, 1_000_000, prepared, () => 0, occurrenceKey),
    ).toEqual([]);
    expect(
      activePreparedExportClipsAt(available, 10_000_000, prepared, () => 0, occurrenceKey),
    ).toEqual([second]);
    expect(
      activePreparedExportClipsAt(available, 15_000_000, prepared, () => 0, occurrenceKey),
    ).toEqual([]);
    expect(filterMissingExportOccurrences([first, second], missingKeys, 'revision-b')).toEqual([
      first,
      second,
    ]);
    expect(missingExportOccurrenceKeys(unavailable, 'audio')).toEqual(missingKeys);
    expect(exportOccurrenceKey(['outer', 'a/inner/part', 'left'], 'revision-a')).not.toBe(firstKey);
    expect(() =>
      assertLegacyExportOccurrencesUnambiguous(indexExportOccurrences(projected, 'revision-a')),
    ).toThrow(/ambiguous/i);
  });

  it('keeps a scoped audio-only omission separate from another occurrence and from visual filtering', () => {
    const project = repeatedNestedProject();
    const leaves = flattenRootTimelineVideoClips(project).filter((clip) => clip.id === 'left');
    const firstKey = exportOccurrenceKey(leaves[0]!.compositionPath, 'rev');
    const secondKey = exportOccurrenceKey(leaves[1]!.compositionPath, 'rev');
    const audioMissing = {
      assetId: 'voice',
      record: {
        id: 'voice',
        kind: 'audio' as const,
        displayName: 'voice.wav',
        sha256: 'b'.repeat(64),
        bytes: 4,
        descriptor: { mimeType: 'audio/wav' },
      },
    };
    const missing = missingExportClips(
      project,
      [audioMissing],
      { left: { sourceAssetId: 'voice' } },
      undefined,
      {
        ownerRevision: 'rev',
        missingByOccurrence: new Map([[firstKey, []]]),
      },
    );
    expect(missing).toMatchObject([
      {
        occurrenceKey: secondKey,
        startUs: 10_000_000,
        endUs: 15_000_000,
        missingVisualSource: false,
        missingAudioSource: true,
      },
    ]);
    expect(
      filterMissingExportOccurrences(leaves, missingExportOccurrenceKeys(missing, 'audio'), 'rev'),
    ).toEqual([leaves[0]]);
    expect(
      filterMissingExportOccurrences(leaves, missingExportOccurrenceKeys(missing, 'visual'), 'rev'),
    ).toEqual(leaves);
  });

  it('refuses before selecting a transition by ambiguous partner IDs', () => {
    const transition = {
      id: 'transition',
      trackId: 'track-0',
      leftClipId: 'left',
      rightClipId: 'right',
      type: 'fade' as const,
      durationUs: 500_000,
    };
    const select = vi.fn(() => transitionsWithoutMissingClips([transition], new Set(['right'])));
    const prepare = () => {
      assertLegacyExportOccurrencesUnambiguous(
        indexExportOccurrences(
          flattenRootTimelineVideoClips(repeatedNestedProject()),
          'revision-a',
        ),
      );
      return select();
    };
    expect(prepare).toThrow(/ambiguous/i);
    expect(select).not.toHaveBeenCalled();
  });

  it('refuses duplicate IDs at source preflight before resolving either source', async () => {
    const resolve = vi.fn(async (assetId: string) => assetId);
    await expect(
      preflightExportClipSources(
        [
          { clipId: 'left', visualAssetId: 'asset-a' },
          { clipId: 'left', visualAssetId: 'asset-b' },
        ],
        resolve,
      ),
    ).rejects.toThrow(/ambiguous/i);
    expect(resolve).not.toHaveBeenCalled();
  });

  it('keeps distinct paths unambiguous even when path segments contain separators', () => {
    const clip = flattenRootTimelineVideoClips(repeatedNestedProject())[0]!;
    const index = indexExportOccurrences(
      [
        { ...clip, id: 'c', compositionPath: ['a/b', 'c'] },
        { ...clip, id: 'b/c', compositionPath: ['a', 'b/c'] },
      ],
      'revision-a',
    );
    expect(index.size).toBe(2);
    expect(() => assertLegacyExportOccurrencesUnambiguous(index)).not.toThrow();
  });

  it('rejects duplicate full paths and preserves ordinary unique clips', () => {
    const ordinary = withClips(emptySpikeProject(), 'track-0', [
      makeVideoClip('only', 0, 1_000_000),
    ]);
    const clips = flattenRootTimelineVideoClips(ordinary);
    expect(() =>
      assertLegacyExportOccurrencesUnambiguous(indexExportOccurrences(clips, 'rev')),
    ).not.toThrow();
    expect(() => indexExportOccurrences([clips[0]!, clips[0]!], 'rev')).toThrow(/ambiguous/i);
  });

  it('keeps every ancestor in the occurrence path', () => {
    const project = repeatedNestedProject();
    const middle = withClips(
      {
        ...project,
        rootCompositionId: 'middle',
        compositions: {
          middle: { ...project.compositions.root!, id: 'middle' },
        },
      },
      'track-0',
      [makeCompositionClip('inner', 0, 10_000_000, 'child')],
    ).compositions.middle!;
    const root = withClips(project, 'track-0', [
      makeCompositionClip('outer-a', 0, 10_000_000, 'middle'),
      makeCompositionClip('outer-b', 10_000_000, 10_000_000, 'middle'),
    ]);
    const occurrences = indexExportOccurrences(
      flattenRootTimelineVideoClips({
        ...root,
        compositions: { ...root.compositions, middle },
      }),
      'rev',
    );
    expect([...occurrences.values()].map((clip) => clip.compositionPath)).toContainEqual([
      'outer-b',
      'inner',
      'left',
    ]);
    expect(occurrences.size).toBe(4);
    expect(() => assertLegacyExportOccurrencesUnambiguous(occurrences)).toThrow(/ambiguous/i);
  });

  it('still refuses a nested remap clipped by its parent before indexing', () => {
    const base = emptySpikeProject({ durationUs: 10_000_000 });
    const child = withClips(
      {
        ...base,
        rootCompositionId: 'child',
        compositions: {
          child: { ...base.compositions.root!, id: 'child' },
        },
      },
      'track-0',
      [
        makeVideoClip('remapped', 0, 10_000_000, {
          timeRemap: {
            version: 2,
            direction: 'forward',
            keyframes: [
              { timeUs: 0, sourceTimeUs: 0, interpolation: 'linear' },
              { timeUs: 10_000_000, sourceTimeUs: 10_000_000, interpolation: 'linear' },
            ],
          },
        }),
      ],
    ).compositions.child!;
    const root = withClips(base, 'track-0', [makeCompositionClip('parent', 0, 4_000_000, 'child')]);
    expect(() =>
      indexExportOccurrences(
        flattenRootTimelineVideoClips({
          ...root,
          compositions: { ...root.compositions, child },
        }),
        'rev',
      ),
    ).toThrow(/clipped time remap/i);
  });
});
