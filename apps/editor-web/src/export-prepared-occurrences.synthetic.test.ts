import { describe, expect, it } from 'vitest';
import { activePreparedExportClipsAt } from './export-media-readiness.js';
import { getExportOccurrenceValue, setExportOccurrenceValue } from './export-occurrences.js';

describe('prepared export occurrence lookup', () => {
  const first = {
    id: 'leaf',
    compositionPath: ['first', 'inner', 'leaf'],
    startUs: 0,
    durationUs: 10,
  };
  const second = {
    id: 'leaf',
    compositionPath: ['second', 'inner', 'leaf'],
    startUs: 0,
    durationUs: 10,
  };
  const key = (clip: typeof first) => JSON.stringify(['saved-a', clip.compositionPath]);

  it('selects only the prepared nested occurrence and rejects a stale revision', () => {
    const media = new Map([[key(second), { stillFrame: {} }]]);
    expect(activePreparedExportClipsAt([first, second], 5, media, () => 0, key)).toEqual([second]);
    expect(
      activePreparedExportClipsAt(
        [first, second],
        5,
        media,
        () => 0,
        (clip) => JSON.stringify(['saved-b', clip.compositionPath]),
      ),
    ).toEqual([]);
  });

  it('keeps prepared media and seek fallbacks separate for reused nested leaves', () => {
    const prepared = new Map<string, string>();
    const fallbacks = new Map<string, string>();
    setExportOccurrenceValue(prepared, first, 'saved-a', 'first-frame-source');
    setExportOccurrenceValue(prepared, second, 'saved-a', 'second-frame-source');
    setExportOccurrenceValue(fallbacks, first, 'saved-a', 'first-seek');
    expect(getExportOccurrenceValue(prepared, first, 'saved-a')).toBe('first-frame-source');
    expect(getExportOccurrenceValue(prepared, second, 'saved-a')).toBe('second-frame-source');
    expect(getExportOccurrenceValue(fallbacks, first, 'saved-a')).toBe('first-seek');
    expect(getExportOccurrenceValue(fallbacks, second, 'saved-a')).toBeUndefined();
    expect(getExportOccurrenceValue(prepared, first, 'saved-b')).toBeUndefined();
    expect(getExportOccurrenceValue(fallbacks, first, 'saved-b')).toBeUndefined();
  });

  it('retains distinct transition partners and ordinary root clips', () => {
    const left = { id: 'left', compositionPath: ['left'], startUs: 0, durationUs: 10 };
    const right = { id: 'right', compositionPath: ['right'], startUs: 0, durationUs: 10 };
    const prepared = new Map<string, { video: object }>();
    setExportOccurrenceValue(prepared, left, undefined, { video: {} });
    setExportOccurrenceValue(prepared, right, undefined, { video: {} });
    expect(
      activePreparedExportClipsAt(
        [left, right],
        5,
        prepared,
        () => 0,
        (clip) => JSON.stringify([null, clip.compositionPath]),
      ),
    ).toEqual([left, right]);
    expect(getExportOccurrenceValue(prepared, right, undefined)).toBeDefined();
    expect(getExportOccurrenceValue(prepared, right, 'saved-a')).toBeUndefined();
  });
});
