import { describe, expect, it } from 'vitest';
import type { CaptionDocumentV1 } from '@joy-media/project-schema';
import {
  assertTranscriptTarget,
  captureTranscriptProjectState,
  placeTranscriptOnTimeline,
  prepareTranscriptInsertion,
  selectTranscriptSource,
} from './caption-transcript-timing.js';
import { applyCaptionProjectCommand } from '@joy-media/captions-core';
import { INITIAL_EDITOR_PROJECT } from './editor-project.js';

const document: CaptionDocumentV1 = {
  id: 'captions-1',
  language: 'en-US',
  direction: 'auto',
  speakers: [],
  words: {
    a: { id: 'a', text: 'Hello', startUs: 300_000, endUs: 600_000 },
    b: { id: 'b', text: 'there', startUs: 700_000, endUs: 1_000_000 },
    c: { id: 'c', text: 'friend', startUs: 5_000_000, endUs: 5_400_000 },
  },
  segments: [
    { id: 's1', startUs: 300_000, endUs: 1_000_000, wordIds: ['a', 'b'] },
    { id: 's2', startUs: 5_000_000, endUs: 5_400_000, wordIds: ['c'] },
  ],
};

describe('prepareTranscriptInsertion', () => {
  it.each([
    ['en-US', 'ltr'],
    ['fa-IR', 'rtl'],
    ['en-US', 'auto'],
    ['fa-IR', 'auto'],
  ] as const)('accepts %s with %s direction and retains target metadata', (language, direction) => {
    const empty = {
      ...document,
      language: language === 'en-US' ? 'fa-IR' : 'en-US',
      direction,
      words: {},
      segments: [],
      styleRef: 'style',
      custom: { retained: true },
    };
    const transcript = { ...document, language };
    assertTranscriptTarget(empty, empty.id, language);
    expect(prepareTranscriptInsertion(empty, transcript)).toMatchObject({
      language,
      direction,
      styleRef: 'style',
      custom: { retained: true },
      words: transcript.words,
    });
  });

  it.each([
    ['en-US', 'rtl'],
    ['fa-IR', 'ltr'],
  ] as const)(
    'rejects %s with explicit %s direction before transcription and insertion',
    (language, direction) => {
      const empty = {
        ...document,
        direction,
        words: {},
        segments: [],
        styleRef: 'style',
        custom: { retained: true },
      };
      const before = structuredClone(empty);
      expect(() => assertTranscriptTarget(empty, empty.id, language)).toThrow(
        /direction.*conflicts.*transcription/i,
      );
      expect(() => prepareTranscriptInsertion(empty, { ...document, language })).toThrow(
        /direction.*conflicts.*transcription/i,
      );
      expect(empty).toEqual(before);
    },
  );
  it('rejects existing captions in either language, including orphan words and manual cues', () => {
    const manual = {
      ...document,
      words: {},
      segments: [{ id: 'manual', startUs: 0, endUs: 1, wordIds: [], textOverride: 'سلام' }],
    };
    const orphan = { ...document, segments: [] };
    for (const existing of [document, { ...document, language: 'fa-IR' }, manual, orphan]) {
      const before = structuredClone(existing);
      expect(() => prepareTranscriptInsertion(existing, document)).toThrow(/empty caption track/i);
      expect(existing).toEqual(before);
    }
  });

  it('rejects ambiguous existing speaker or provenance data and a missing or mismatched target', () => {
    const empty = { ...document, words: {}, segments: [] };
    expect(() =>
      prepareTranscriptInsertion({ ...empty, speakers: [{ id: 's', name: 'Speaker' }] }, document),
    ).toThrow(/empty caption track/i);
    expect(() =>
      prepareTranscriptInsertion(
        { ...empty, provenance: { providerId: 'p', modelId: 'm', createdAt: 'now' } },
        document,
      ),
    ).toThrow(/empty caption track/i);
    expect(() => prepareTranscriptInsertion(undefined, document)).toThrow(/no longer exists/i);
    expect(() => prepareTranscriptInsertion(empty, { ...document, id: 'other' })).toThrow(
      /does not match/i,
    );
  });

  it('keeps target metadata and other language documents, and the replacement inverse restores the exact target', () => {
    const empty = {
      ...document,
      language: 'fa-IR',
      words: {},
      segments: [],
      styleRef: 'style',
      animationRef: 'animation',
      custom: { retained: true },
    };
    const other = { ...document, id: 'other', language: 'fa-IR', extra: { retained: true } };
    const base = {
      ...INITIAL_EDITOR_PROJECT,
      captionDocuments: { ...INITIAL_EDITOR_PROJECT.captionDocuments, [empty.id]: empty, other },
    };
    const replacement = prepareTranscriptInsertion(empty, document);
    expect(replacement).toMatchObject({
      language: 'en-US',
      words: document.words,
      segments: document.segments,
      styleRef: 'style',
      animationRef: 'animation',
      custom: { retained: true },
    });
    const applied = applyCaptionProjectCommand(base, {
      type: 'caption.replaceDocument',
      payload: { documentId: empty.id, document: replacement },
    });
    expect(applied.project.captionDocuments.other).toEqual(other);
    expect(applyCaptionProjectCommand(applied.project, applied.inverse).project).toEqual(base);
  });
});

describe('captureTranscriptProjectState', () => {
  it('rejects a result after a timeline ripple or a caption edit without changing either state', () => {
    const timeline = { clips: [{ id: 'linked', startUs: 4_000_000 }] };
    const captions = { ...document, language: 'fa-IR', extra: { preserved: true } };
    const session = { timelineProject: timeline, visualProject: { captions } };
    const beforeRipple = captureTranscriptProjectState(session);
    expect(beforeRipple()).toBe(true);
    session.timelineProject = { clips: [{ id: 'linked', startUs: 3_000_000 }] };
    expect(beforeRipple()).toBe(false);
    expect(timeline.clips[0]?.startUs).toBe(4_000_000);

    const beforeCaptionEdit = captureTranscriptProjectState(session);
    const edited = { ...captions, words: { ...captions.words } };
    session.visualProject = { captions: edited };
    expect(beforeCaptionEdit()).toBe(false);
    expect(session.visualProject.captions).toEqual(edited);
    expect(edited.language).toBe('fa-IR');
    expect(edited.extra).toEqual({ preserved: true });
  });
});

describe('placeTranscriptOnTimeline', () => {
  it('moves the words to where the clip starts on the timeline', () => {
    const placed = placeTranscriptOnTimeline(document, {
      offsetUs: 40_000_000,
      sourceInUs: 0,
      durationUs: 8_000_000,
    });
    expect(placed.words['a']).toMatchObject({ startUs: 40_300_000, endUs: 40_600_000 });
    expect(placed.segments[0]).toMatchObject({ startUs: 40_300_000, endUs: 41_000_000 });
    expect(placed.segments[1]).toMatchObject({ startUs: 45_000_000 });
  });

  it('drops speech that the trim cut off and keeps the rest', () => {
    const placed = placeTranscriptOnTimeline(document, {
      offsetUs: 10_000_000,
      sourceInUs: 4_000_000,
      durationUs: 2_000_000,
    });
    expect(Object.keys(placed.words)).toEqual(['c']);
    expect(placed.segments).toHaveLength(1);
    expect(placed.words['c']).toMatchObject({ startUs: 11_000_000 });
  });

  it('squeezes the words of a clip played at double speed', () => {
    const placed = placeTranscriptOnTimeline(document, {
      offsetUs: 0,
      sourceInUs: 0,
      durationUs: 4_000_000,
      playbackRate: 2,
    });
    expect(placed.words['a']).toMatchObject({ startUs: 150_000, endUs: 300_000 });
    // Four seconds at double speed play eight seconds of the file, so the last word is kept too.
    expect(placed.words['c']).toMatchObject({ startUs: 2_500_000 });
  });

  it('clips partially audible words and retains their ordered references and metadata', () => {
    const placed = placeTranscriptOnTimeline(document, {
      offsetUs: 10_000_000,
      sourceInUs: 500_000,
      durationUs: 400_000,
    });
    expect(placed.words['a']).toEqual({
      ...document.words['a'],
      startUs: 10_000_000,
      endUs: 10_100_000,
    });
    expect(placed.words['b']).toEqual({
      ...document.words['b'],
      startUs: 10_200_000,
      endUs: 10_400_000,
    });
    expect(placed.segments[0]).toMatchObject({
      wordIds: ['a', 'b'],
      startUs: 10_000_000,
      endUs: 10_400_000,
    });
    expect(document.words['a']?.startUs).toBe(300_000);
  });

  it('does not invent word time beyond the clip when rounding collapses an interval', () => {
    const tiny: CaptionDocumentV1 = {
      ...document,
      words: { a: { id: 'a', text: 'a', startUs: 19, endUs: 20 } },
      segments: [{ id: 's', startUs: 19, endUs: 20, wordIds: ['a'] }],
    };
    const placed = placeTranscriptOnTimeline(tiny, {
      offsetUs: 100,
      sourceInUs: 0,
      durationUs: 2,
      playbackRate: 10,
    });
    expect(placed.words).toEqual({});
    expect(placed.segments).toEqual([]);
  });

  it('drops words for a zero-duration clip even when a word straddles its source point', () => {
    const placed = placeTranscriptOnTimeline(document, {
      offsetUs: 10,
      sourceInUs: 400_000,
      durationUs: 0,
    });
    expect(placed.words).toEqual({});
    expect(placed.segments).toEqual([]);
  });
});

describe('selectTranscriptSource', () => {
  const audio = {
    id: 'voice',
    kind: 'video' as const,
    assetId: 'audio',
    startUs: 10,
    durationUs: 10,
    sourceInUs: 3,
  };
  const video = {
    id: 'picture',
    kind: 'video' as const,
    assetId: 'video',
    startUs: 0,
    durationUs: 10,
    sourceInUs: 0,
  };
  it('prefers selected audio away from the playhead over active video', () => {
    expect(
      selectTranscriptSource(
        [
          { clip: audio, audible: true },
          { clip: video, audible: true },
        ],
        ['voice'],
        video,
        undefined,
      ),
    ).toBe(audio);
  });
  it.each(['voice', 'picture'])(
    'rejects selected muted or disabled media %s instead of choosing unrelated video',
    (id) => {
      expect(() =>
        selectTranscriptSource(
          [{ clip: id === 'voice' ? audio : video, audible: false }],
          [id],
          video,
          undefined,
        ),
      ).toThrow(/muted or disabled/i);
    },
  );
  it('chooses the first audible selected clip when another selected clip is muted', () => {
    expect(
      selectTranscriptSource(
        [
          { clip: audio, audible: false },
          { clip: video, audible: true },
        ],
        ['voice', 'picture'],
        undefined,
        undefined,
      ),
    ).toBe(video);
  });
  it('rejects a selected nested clip instead of using unrelated media at the playhead', () => {
    expect(() =>
      selectTranscriptSource(
        [{ clip: audio, audible: true, root: false }],
        ['voice'],
        video,
        undefined,
      ),
    ).toThrow(/nested clips/i);
  });
  it('uses active video then active audio when no media is selected', () => {
    expect(selectTranscriptSource([], [], video, audio)).toBe(video);
    expect(selectTranscriptSource([], [], undefined, audio)).toBe(audio);
  });
});
