import { describe, expect, it } from 'vitest';
import { applyTransaction } from '@joy-media/commands';
import {
  validateJoyProjectV1,
  type CaptionDocumentV1,
  type JoyProjectV1,
  type VideoClip,
} from '@joy-media/project-schema';
import { buildReferenceSpikeProject } from '@joy-media/test-fixtures';
import { buildCaptionLayerInsertion } from './caption-layer.js';
import {
  captureTranscriptSource,
  captureContiguousTranscriptSource,
  createTranscriptSourceAssociation,
  placeTranscriptOnTimeline,
  prepareTranscriptInsertion,
  transcriptSourceStatus,
} from './caption-transcript-timing.js';
import { EditorSession } from './editor-session.js';
import { INITIAL_EDITOR_PROJECT } from './editor-project.js';
import { buildSpeechCaptionCues } from './speech-caption-cues.js';
import { buildCaptionWordRipple, eligibleCaptionWordIds } from './caption-word-ripple.js';
import { bindMediaClipToProject, mediaControllerIdFor } from './media-project.js';

function fixture() {
  const originalTimeline = buildReferenceSpikeProject();
  const layer = buildCaptionLayerInsertion({
    timeline: originalTimeline,
    project: INITIAL_EDITOR_PROJECT,
    token: 'source-test',
  });
  const timeline = applyTransaction(originalTimeline, layer.timeline).project;
  const empty = {
    ...layer.project.captionDocuments[layer.documentId]!,
    styleRef: 'kept-style',
    animationRef: 'kept-animation',
    extension: { kept: true },
  };
  const visual = {
    ...layer.project,
    captionDocuments: { ...layer.project.captionDocuments, [empty.id]: empty },
  };
  const media = timeline.compositions.root!.tracks[0]!.clips[0] as VideoClip;
  const input = {
    projectId: timeline.id,
    controlPlaneProjectId: 'synthetic-worker-project',
    timeline,
    visual,
    documentId: empty.id,
    media,
  };
  const source = captureTranscriptSource(input);
  const raw: CaptionDocumentV1 = {
    id: empty.id,
    language: 'en-US',
    direction: 'auto',
    speakers: [],
    words: { w: { id: 'w', text: 'Hello', startUs: 5_200_000, endUs: 5_600_000, confidence: 0.9 } },
    segments: [{ id: 's', startUs: 5_200_000, endUs: 5_600_000, wordIds: ['w'] }],
    provenance: { providerId: 'local', modelId: 'synthetic', createdAt: 'now' },
  };
  const placed = buildSpeechCaptionCues(placeTranscriptOnTimeline(raw, source.placement));
  const transcriptSource = createTranscriptSourceAssociation(source, raw, placed);
  const document = prepareTranscriptInsertion(empty, { ...placed, transcriptSource });
  return { input, timeline, visual, empty, source, raw, placed, document };
}

describe('transcript source association', () => {
  it('keeps matching asset digest metadata unverified', () => {
    const f = fixture();
    const visual = structuredClone(f.visual);
    Object.assign(visual.assets[f.input.media.assetId]!, { sha256: 'a'.repeat(64) });
    const input = { ...f.input, visual };
    const source = captureTranscriptSource(input);
    const association = createTranscriptSourceAssociation(source, f.raw, f.placed);
    const document = prepareTranscriptInsertion(f.empty, {
      ...f.placed,
      transcriptSource: association,
    });
    const withDocument = {
      ...visual,
      captionDocuments: { ...visual.captionDocuments, [f.empty.id]: document },
    };
    expect(association.sourceBytes).toBe('unverified');
    expect(transcriptSourceStatus({ ...input, visual: withDocument })).toBe('source-unverified');
  });

  it('transcribes and removes a word across one contiguous same-original split with one undo', () => {
    const base = buildReferenceSpikeProject();
    const root = base.compositions.root!;
    const one = {
      ...base,
      compositions: {
        ...base.compositions,
        root: { ...root, tracks: [{ ...root.tracks[0]!, clips: [root.tracks[0]!.clips[0]!] }] },
      },
    };
    const original = one.compositions.root.tracks[0]!.clips[0] as VideoClip;
    const split = applyTransaction(one, {
      label: 'Split',
      commands: [
        {
          type: 'timeline.splitClip',
          payload: {
            compositionId: 'root',
            trackId: 'track-0',
            clipId: original.id,
            atUs: 2_000_000,
            newClipId: 'existing-right',
          },
        },
      ],
    }).project;
    const clips = split.compositions.root!.tracks[0]!.clips as readonly VideoClip[];
    const initial = {
      ...INITIAL_EDITOR_PROJECT,
      visualObjects: {},
      compositions: {
        ...INITIAL_EDITOR_PROJECT.compositions,
        root: { ...INITIAL_EDITOR_PROJECT.compositions.root!, tracks: [] },
      },
    };
    let bound: JoyProjectV1 = initial;
    bound = bindMediaClipToProject(
      bound,
      { id: original.assetId, kind: 'audio', displayName: 'Audio' },
      original.id,
    );
    bound = {
      ...bound,
      pluginData: {
        ...bound.pluginData,
        'joy.clipObjects': {
          ...(bound.pluginData['joy.clipObjects'] as Record<string, string>),
          'existing-right': mediaControllerIdFor(original.id),
        },
      },
    };
    const layer = buildCaptionLayerInsertion({
      timeline: split,
      project: bound,
      token: 'boundary',
    });
    const timeline = applyTransaction(split, layer.timeline).project;
    const visual = {
      ...layer.project,
      audio: {
        clips: Object.fromEntries(
          clips.map((clip) => [clip.id, { gain: 1, pan: 0, mute: false, solo: false }]),
        ),
        buses: [
          { id: 'master', name: 'Master', gain: 1, pan: 0, mute: false, solo: false, inputs: [] },
        ],
        effects: [],
      },
      universalTimeline: {
        ...layer.project.universalTimeline!,
        items: [
          ...clips.map((clip, index) => ({
            id: clip.id,
            compositionId: 'root',
            trackId: 'track-0',
            elementKind: 'audio' as const,
            startUs: clip.startUs,
            durationUs: clip.durationUs,
            source: { kind: 'asset' as const, id: clip.assetId },
            sourceInUs: clip.sourceInUs,
            withinTrackOrder: index,
          })),
          ...layer.project.universalTimeline!.items,
        ],
      },
    };
    const input = {
      projectId: timeline.id,
      controlPlaneProjectId: 'worker-project',
      timeline,
      visual,
      documentId: layer.documentId,
      media: clips[1]!,
    };
    const source = captureContiguousTranscriptSource(input);
    expect(source.fragments).toHaveLength(2);
    expect(source.media.clip).toMatchObject({
      id: original.id,
      startUs: 0,
      durationUs: 10_000_000,
      sourceInUs: 5_000_000,
    });
    const raw: CaptionDocumentV1 = {
      id: layer.documentId,
      language: 'en-US',
      direction: 'auto',
      speakers: [],
      words: {
        a: { id: 'a', text: 'alpha', startUs: 5_500_000, endUs: 5_700_000 },
        b: { id: 'b', text: 'bravo', startUs: 6_800_000, endUs: 7_200_000 },
        c: { id: 'c', text: 'charlie', startUs: 8_000_000, endUs: 8_200_000 },
      },
      segments: [{ id: 's', startUs: 5_500_000, endUs: 8_200_000, wordIds: ['a', 'b', 'c'] }],
    };
    const placed = buildSpeechCaptionCues(placeTranscriptOnTimeline(raw, source.placement));
    const association = createTranscriptSourceAssociation(source, raw, placed, {
      version: 1,
      jobId: 'job',
      assetId: original.assetId,
      sha256: 'a'.repeat(64),
      bytes: 1,
    });
    const document = prepareTranscriptInsertion(visual.captionDocuments[layer.documentId], {
      ...placed,
      transcriptSource: association,
    });
    const populated = {
      ...visual,
      captionDocuments: { ...visual.captionDocuments, [document.id]: document },
    };
    expect(validateJoyProjectV1(populated)).toEqual([]);
    expect(eligibleCaptionWordIds(document).has('b')).toBe(true);
    expect(transcriptSourceStatus({ ...input, visual: populated })).toBe('source-unverified');
    const plan = buildCaptionWordRipple({
      ...input,
      visual: populated,
      wordId: 'b',
      token: 'boundary',
    });
    const session = new EditorSession(
      { getItem: () => null, setItem: () => undefined },
      timeline,
      populated,
    );
    session.dispatchCompound('Trim transcript word', {
      expectedVisualProject: populated,
      document: plan.document,
      timeline: plan.timeline,
    });
    expect(session.timelineProject.compositions.root!.tracks[0]!.clips).toMatchObject([
      { id: original.id, startUs: 0, durationUs: 1_800_000, sourceInUs: 5_000_000 },
      { id: 'existing-right', startUs: 1_800_000, durationUs: 7_800_000, sourceInUs: 7_200_000 },
    ]);
    expect(session.visualProject.captionDocuments[document.id]!.words.c!.startUs).toBe(2_600_000);
    expect(session.visualProject.pluginData['joy.clipObjects']).toMatchObject({
      [original.id]: mediaControllerIdFor(original.id),
      'existing-right': mediaControllerIdFor(original.id),
    });
    expect(session.visualProject.pluginData['joy.clipMediaKinds']).toEqual({
      [original.id]: 'audio',
    });
    expect(session.visualProject.audio?.clips).toEqual(visual.audio.clips);
    expect(
      transcriptSourceStatus({
        ...input,
        timeline: session.timelineProject,
        visual: session.visualProject,
      }),
    ).toBe('source-unverified');
    expect(validateJoyProjectV1(session.visualProject)).toEqual([]);
    const crossingState = structuredClone(session.timelineProject);
    const next = buildCaptionWordRipple({
      ...input,
      timeline: session.timelineProject,
      visual: session.visualProject,
      wordId: 'a',
      token: 'repeat',
    });
    session.dispatchCompound('Trim transcript word', {
      expectedVisualProject: session.visualProject,
      document: next.document,
      timeline: next.timeline,
    });
    expect(Object.keys(session.visualProject.captionDocuments[document.id]!.words)).toEqual(['c']);
    expect(session.visualProject.audio?.clips['word-cut-repeat-right']).toEqual({
      gain: 1,
      pan: 0,
      mute: false,
      solo: false,
    });
    session.undo();
    expect(session.timelineProject).toEqual(crossingState);
    session.undo();
    expect(session.timelineProject).toEqual(timeline);
    expect(session.visualProject).toEqual(populated);
    session.redo();
    expect(session.timelineProject.compositions.root!.tracks[0]!.clips[1]!.startUs).toBe(1_800_000);
    const authored = structuredClone(populated);
    Object.assign(authored.audio!.clips[original.id]!, { gain: 0.5 });
    expect(() =>
      buildCaptionWordRipple({ ...input, visual: authored, wordId: 'b', token: 'authored' }),
    ).toThrow();
    const gap = structuredClone(timeline);
    Object.assign(gap.compositions.root!.tracks[0]!.clips[1]!, {
      sourceInUs: clips[1]!.sourceInUs + 1,
    });
    expect(
      captureContiguousTranscriptSource({
        ...input,
        timeline: gap,
        media: gap.compositions.root!.tracks[0]!.clips[1] as VideoClip,
      }).fragments,
    ).toBeUndefined();
    expect(() =>
      buildCaptionWordRipple({
        ...input,
        timeline: gap,
        visual: populated,
        wordId: 'b',
        token: 'bad',
      }),
    ).toThrow();
    const forged = structuredClone(populated);
    const claimed = forged.captionDocuments[document.id]!.transcriptSource!;
    const fragment = claimed.fragments![1]!;
    Object.assign(fragment, {
      sourceInUs: fragment.sourceInUs + 1,
      durationUs: fragment.durationUs - 1,
    });
    expect(validateJoyProjectV1(forged).length).toBeGreaterThan(0);
    const otherAsset = structuredClone(timeline);
    Object.assign(otherAsset.compositions.root!.tracks[0]!.clips[1]!, { assetId: 'other-asset' });
    expect(() =>
      buildCaptionWordRipple({
        ...input,
        timeline: otherAsset,
        visual: populated,
        wordId: 'b',
        token: 'bad',
      }),
    ).toThrow();
  });

  it.each(['audio', 'video'] as const)(
    'ripples imported %s with a single compound undo and rejects unsafe state',
    (mediaKind) => {
      const base = buildReferenceSpikeProject();
      const root = base.compositions.root!;
      const timeline = {
        ...base,
        compositions: {
          ...base.compositions,
          root: { ...root, tracks: [{ ...root.tracks[0]!, clips: [root.tracks[0]!.clips[0]!] }] },
        },
      };
      const initial = {
        ...INITIAL_EDITOR_PROJECT,
        visualObjects: {},
        compositions: {
          ...INITIAL_EDITOR_PROJECT.compositions,
          root: { ...INITIAL_EDITOR_PROJECT.compositions.root!, tracks: [] },
        },
      };
      const initialMedia = timeline.compositions.root!.tracks[0]!.clips[0] as VideoClip;
      const bound = bindMediaClipToProject(
        initial,
        { id: initialMedia.assetId, kind: mediaKind, displayName: 'Sample intro' },
        initialMedia.id,
      );
      const layer = buildCaptionLayerInsertion({ timeline, project: bound, token: 'trim-test' });
      const withLayer = applyTransaction(timeline, layer.timeline).project;
      const media = withLayer.compositions.root!.tracks[0]!.clips[0] as VideoClip;
      const source = captureTranscriptSource({
        projectId: timeline.id,
        controlPlaneProjectId: 'worker-project',
        timeline: withLayer,
        visual: layer.project,
        documentId: layer.documentId,
        media,
      });
      const raw: CaptionDocumentV1 = {
        id: layer.documentId,
        language: 'en-US',
        direction: 'auto',
        speakers: [],
        words: {
          a: { id: 'a', text: 'one', startUs: 6_000_000, endUs: 6_200_000 },
          b: { id: 'b', text: 'two', startUs: 7_000_000, endUs: 7_300_000 },
          c: { id: 'c', text: 'three', startUs: 8_000_000, endUs: 8_200_000 },
        },
        segments: [{ id: 's', startUs: 6_000_000, endUs: 8_200_000, wordIds: ['a', 'b', 'c'] }],
      };
      const placed = buildSpeechCaptionCues(placeTranscriptOnTimeline(raw, source.placement));
      const workerSource = {
        version: 1 as const,
        jobId: 'job',
        assetId: media.assetId,
        sha256: 'a'.repeat(64),
        bytes: 1,
      };
      const association = createTranscriptSourceAssociation(source, raw, placed, workerSource);
      const document = prepareTranscriptInsertion(
        layer.project.captionDocuments[layer.documentId],
        { ...placed, transcriptSource: association },
      );
      const visual = {
        ...layer.project,
        captionDocuments: { ...layer.project.captionDocuments, [layer.documentId]: document },
      };
      const input = {
        projectId: timeline.id,
        controlPlaneProjectId: 'worker-project',
        timeline: withLayer,
        visual,
        documentId: layer.documentId,
        wordId: 'b',
        token: 'one',
      };
      const mediaItem = {
        id: media.id,
        compositionId: 'root',
        trackId: 'track-0',
        elementKind: mediaKind,
        startUs: media.startUs,
        durationUs: media.durationUs,
        source: { kind: 'asset' as const, id: media.assetId },
        sourceInUs: media.sourceInUs,
        withinTrackOrder: 0,
      };
      const visualWithMedia = {
        ...visual,
        universalTimeline: {
          ...visual.universalTimeline!,
          items: [...visual.universalTimeline!.items, mediaItem],
        },
      };
      const plan = buildCaptionWordRipple({ ...input, visual: visualWithMedia });
      const projected = buildCaptionWordRipple({
        ...input,
        visual: visualWithMedia,
        token: 'media',
      });
      expect(
        projected.document.universalTimeline!.items.find(
          (item) => item.id === 'word-cut-media-right',
        ),
      ).toMatchObject({
        startUs: 2_000_000,
        sourceInUs: 7_300_000,
        durationUs: 7_700_000,
      });
      const session = new EditorSession(
        { getItem: () => null, setItem: () => undefined },
        withLayer,
        visualWithMedia,
      );
      session.dispatchCompound('Trim transcript word', {
        expectedVisualProject: visualWithMedia,
        document: plan.document,
        timeline: plan.timeline,
      });
      expect(session.visualProject.captionDocuments[layer.documentId]!.words.c!.startUs).toBe(
        2_700_000,
      );
      expect(session.visualProject.captionDocuments[layer.documentId]!.words.b).toBeUndefined();
      expect(session.timelineProject.compositions.root!.tracks[0]!.clips).toHaveLength(2);
      const rightId = 'word-cut-one-right';
      const rightController = mediaControllerIdFor(rightId);
      expect(session.visualProject.pluginData['joy.clipObjects']).toMatchObject({
        [rightId]: rightController,
      });
      expect(session.visualProject.pluginData['joy.clipMediaKinds']).toMatchObject({
        [rightId]: mediaKind,
      });
      expect(session.visualProject.visualObjects[rightController]).toEqual({
        ...visual.visualObjects[mediaControllerIdFor(media.id)]!,
        id: rightController,
      });
      expect(validateJoyProjectV1(session.visualProject)).toEqual([]);
      expect(
        transcriptSourceStatus({
          ...input,
          timeline: session.timelineProject,
          visual: session.visualProject,
        }),
      ).toBe('source-unverified');
      const firstVisual = structuredClone(session.visualProject);
      const firstTimeline = structuredClone(session.timelineProject);
      const altered = structuredClone(firstTimeline);
      Object.assign(altered.compositions.root!.tracks[0]!.clips[1]!, { sourceInUs: 1 });
      expect(transcriptSourceStatus({ ...input, timeline: altered, visual: firstVisual })).toBe(
        'stale',
      );
      expect(() =>
        buildCaptionWordRipple({ ...input, timeline: altered, visual: firstVisual, wordId: 'c' }),
      ).toThrow();
      const crossing = structuredClone(firstVisual);
      Object.assign(crossing.captionDocuments[layer.documentId]!.words.c!, {
        startUs: 1_900_000,
        endUs: 2_100_000,
      });
      expect(() =>
        buildCaptionWordRipple({
          ...input,
          timeline: firstTimeline,
          visual: crossing,
          wordId: 'c',
        }),
      ).toThrow();
      const second = buildCaptionWordRipple({
        ...input,
        visual: session.visualProject,
        timeline: session.timelineProject,
        wordId: 'c',
        token: 'two',
      });
      session.dispatchCompound('Trim transcript word', {
        expectedVisualProject: session.visualProject,
        document: second.document,
        timeline: second.timeline,
      });
      expect(Object.keys(session.visualProject.captionDocuments[layer.documentId]!.words)).toEqual([
        'a',
      ]);
      expect(session.timelineProject.compositions.root!.tracks[0]!.clips).toHaveLength(3);
      expect(validateJoyProjectV1(session.visualProject)).toEqual([]);
      expect(
        transcriptSourceStatus({
          ...input,
          timeline: session.timelineProject,
          visual: session.visualProject,
        }),
      ).toBe('source-unverified');
      session.undo();
      expect(session.visualProject).toEqual(firstVisual);
      expect(session.timelineProject).toEqual(firstTimeline);
      session.redo();
      expect(Object.keys(session.visualProject.captionDocuments[layer.documentId]!.words)).toEqual([
        'a',
      ]);
      session.undo();
      session.undo();
      expect(session.visualProject).toEqual(visualWithMedia);
      expect(session.timelineProject).toEqual(withLayer);
      const locked = structuredClone(withLayer);
      Object.assign(locked.compositions.root!.tracks[0]!, { locked: true });
      expect(() => buildCaptionWordRipple({ ...input, timeline: locked })).toThrow();
      const extraBinding = {
        ...visual,
        pluginData: { ...visual.pluginData, 'other.effects': { [media.id]: { gain: 1 } } },
      };
      expect(() => buildCaptionWordRipple({ ...input, visual: extraBinding })).toThrow();
      const authored = structuredClone(visual);
      Object.assign(authored.visualObjects[mediaControllerIdFor(media.id)]!, {
        effects: [{ id: 'unsafe' }],
      });
      expect(() => buildCaptionWordRipple({ ...input, visual: authored })).toThrow();
      const changedClip = structuredClone(withLayer);
      Object.assign(changedClip.compositions.root!.tracks[0]!.clips[0]!, {
        sourceInUs: media.sourceInUs + 1,
      });
      expect(() => buildCaptionWordRipple({ ...input, timeline: changedClip })).toThrow();
      const unsupportedRange = {
        ...visualWithMedia,
        universalTimeline: {
          ...visualWithMedia.universalTimeline,
          items: visualWithMedia.universalTimeline.items.map((item) =>
            item.id === media.id ? { ...item, sourceOutUs: 99 } : item,
          ),
        },
      };
      expect(() => buildCaptionWordRipple({ ...input, visual: unsupportedRange })).toThrow();
    },
  );

  it('retains a matching worker observation without marking it verified', () => {
    const f = fixture();
    const workerSource = {
      version: 1 as const,
      jobId: 'job-1',
      assetId: f.input.media.assetId,
      sha256: 'a'.repeat(64),
      bytes: 12,
    };
    const association = createTranscriptSourceAssociation(f.source, f.raw, f.placed, workerSource);
    const document = prepareTranscriptInsertion(f.empty, {
      ...f.placed,
      transcriptSource: association,
    });
    const visual = {
      ...f.visual,
      captionDocuments: { ...f.visual.captionDocuments, [f.empty.id]: document },
    };
    expect(association.workerSource).toEqual(workerSource);
    expect(transcriptSourceStatus({ ...f.input, visual })).toBe('source-unverified');
    expect(() =>
      createTranscriptSourceAssociation(f.source, f.raw, f.placed, {
        ...workerSource,
        assetId: 'other',
      }),
    ).toThrow();
  });

  it('survives production session replay and undo/redo without losing caption metadata', () => {
    const f = fixture();
    const values = new Map<string, string>();
    const storage = {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => {
        values.set(key, value);
      },
    };
    const session = new EditorSession(storage, f.timeline, f.visual);
    session.dispatchVisualObjects({
      label: 'Transcribe',
      commands: [
        {
          type: 'caption.replaceDocument',
          payload: { documentId: f.empty.id, document: f.document },
        },
      ],
    });
    const inserted = session.visualProject.captionDocuments[f.empty.id]!;
    expect(inserted).toMatchObject({
      styleRef: 'kept-style',
      animationRef: 'kept-animation',
      extension: { kept: true },
      provenance: f.raw.provenance,
    });
    expect(
      transcriptSourceStatus({
        ...f.input,
        timeline: session.timelineProject,
        visual: session.visualProject,
      }),
    ).toBe('source-unverified');
    const reopened = new EditorSession(storage, f.timeline, f.visual);
    expect(reopened.visualProject.captionDocuments[f.empty.id]).toEqual(inserted);
    expect(
      transcriptSourceStatus({
        ...f.input,
        timeline: reopened.timelineProject,
        visual: reopened.visualProject,
      }),
    ).toBe('source-unverified');
    session.undo();
    expect(session.visualProject.captionDocuments[f.empty.id]).toEqual(f.empty);
    session.redo();
    expect(session.visualProject.captionDocuments[f.empty.id]).toEqual(inserted);
    session.dispatchVisualObjects({
      label: 'Retime word',
      commands: [
        {
          type: 'caption.setWordTiming',
          payload: { documentId: f.empty.id, wordId: 'w', startUs: 210_000, endUs: 600_000 },
        },
      ],
    });
    const edited = new EditorSession(storage, f.timeline, f.visual);
    expect(
      transcriptSourceStatus({
        ...f.input,
        timeline: edited.timelineProject,
        visual: edited.visualProject,
      }),
    ).toBe('stale');
    session.undo();
    expect(session.visualProject.captionDocuments[f.empty.id]).toEqual(inserted);
  });

  it('never marks a changed project, media, caption placement or word evidence current', () => {
    const f = fixture();
    const visual = {
      ...f.visual,
      captionDocuments: { ...f.visual.captionDocuments, [f.empty.id]: f.document },
    };
    const base = { ...f.input, visual };
    expect(transcriptSourceStatus(base)).toBe('source-unverified');
    expect(transcriptSourceStatus({ ...base, projectId: 'another-project' })).toBe('stale');
    expect(
      transcriptSourceStatus({ ...base, controlPlaneProjectId: 'another-worker-project' }),
    ).toBe('stale');
    const changedTimeline = structuredClone(f.timeline);
    Object.assign(changedTimeline.compositions.root!.tracks[0]!.clips[0]!, {
      sourceInUs: f.input.media.sourceInUs + 1,
    });
    expect(transcriptSourceStatus({ ...base, timeline: changedTimeline })).toBe('stale');
    const changedCaption = structuredClone(visual);
    const caption = changedCaption.compositions
      .root!.tracks.flatMap((track) => track.clips)
      .find((clip) => clip.id === 'caption-source-test')!;
    Object.assign(caption, { startUs: caption.startUs + 1 });
    expect(transcriptSourceStatus({ ...base, visual: changedCaption })).toBe('stale');
    const changedClassicCaption = structuredClone(f.timeline);
    const classicCaption = changedClassicCaption.compositions
      .root!.tracks.flatMap((track) => track.clips)
      .find((clip) => clip.id === 'caption-source-test')!;
    Object.assign(classicCaption, { durationUs: classicCaption.durationUs - 1 });
    expect(transcriptSourceStatus({ ...base, timeline: changedClassicCaption })).toBe('stale');
    const changedWords = structuredClone(visual);
    Object.assign(changedWords.captionDocuments[f.empty.id]!.words.w!, { text: 'Changed' });
    expect(transcriptSourceStatus({ ...base, visual: changedWords })).toBe('stale');
    const changedCue = structuredClone(visual);
    Object.assign(changedCue.captionDocuments[f.empty.id]!.segments[0]!, {
      textOverride: 'Changed',
    });
    expect(transcriptSourceStatus({ ...base, visual: changedCue })).toBe('stale');
    const changedAsset = structuredClone(visual);
    Object.assign(changedAsset.assets[f.input.media.assetId]!, { sha256: '0'.repeat(64) });
    expect(transcriptSourceStatus({ ...base, visual: changedAsset })).toBe('stale');
  });

  it('rejects malformed stored associations and unsupported source mappings', () => {
    const f = fixture();
    const visual = {
      ...f.visual,
      captionDocuments: { ...f.visual.captionDocuments, [f.empty.id]: f.document },
    };
    expect(
      validateJoyProjectV1(visual).filter(
        (d) => d.code === 'PROJECT_SCHEMA_V1_CAPTION_TRANSCRIPT_SOURCE',
      ),
    ).toEqual([]);
    const malformed = structuredClone(visual);
    Object.assign(malformed.captionDocuments[f.empty.id]!.transcriptSource!.media, {
      sourceEndUs: 0,
    });
    expect(
      validateJoyProjectV1(malformed).some(
        (d) => d.code === 'PROJECT_SCHEMA_V1_CAPTION_TRANSCRIPT_SOURCE',
      ),
    ).toBe(true);
    const mismatchedSourceWord = structuredClone(visual);
    Object.assign(
      mismatchedSourceWord.captionDocuments[f.empty.id]!.transcriptSource!.sourceWords.w!,
      { text: 'Different source' },
    );
    expect(
      validateJoyProjectV1(mismatchedSourceWord).some(
        (d) => d.code === 'PROJECT_SCHEMA_V1_CAPTION_TRANSCRIPT_SOURCE',
      ),
    ).toBe(true);
    const changedWords = structuredClone(visual);
    Object.assign(changedWords.captionDocuments[f.empty.id]!.words.w!, { startUs: 210_000 });
    expect(
      validateJoyProjectV1(changedWords).some(
        (d) => d.code === 'PROJECT_SCHEMA_V1_CAPTION_TRANSCRIPT_SOURCE',
      ),
    ).toBe(false);
    expect(transcriptSourceStatus({ ...f.input, visual: changedWords })).toBe('stale');
    for (const change of [
      { reversed: true },
      { playbackRate: 0 },
      {
        timeRemap: {
          version: 2,
          direction: 'forward',
          keyframes: [{ timeUs: 0, sourceTimeUs: 5_000_000, interpolation: 'linear' }],
        },
      },
    ]) {
      const unsupported = structuredClone(f.timeline);
      const clip = unsupported.compositions.root!.tracks[0]!.clips[0] as VideoClip;
      Object.assign(clip, change);
      expect(() =>
        captureTranscriptSource({ ...f.input, timeline: unsupported, media: clip }),
      ).toThrow();
    }
    expect(() =>
      captureTranscriptSource({
        ...f.input,
        media: { ...f.input.media, compositionPath: ['parent', f.input.media.id] },
      }),
    ).toThrow();
    expect(() =>
      prepareTranscriptInsertion(
        { ...f.empty, transcriptSource: f.document.transcriptSource! },
        f.placed,
      ),
    ).toThrow(/empty caption track/i);

    const faster = structuredClone(f.timeline);
    const fasterClip = faster.compositions.root!.tracks[0]!.clips[0] as VideoClip;
    Object.assign(fasterClip, { startUs: 2_000_000, durationUs: 4_000_000, playbackRate: 2 });
    const source = captureTranscriptSource({ ...f.input, timeline: faster, media: fasterClip });
    const placed = buildSpeechCaptionCues(placeTranscriptOnTimeline(f.raw, source.placement));
    const association = createTranscriptSourceAssociation(source, f.raw, placed);
    expect(association.media.sourceEndUs).toBe(13_000_000);
    expect(association.sourceWords.w).toMatchObject({ startUs: 5_200_000, endUs: 5_600_000 });
    expect(association.placedWords.w).toMatchObject({ startUs: 2_100_000, endUs: 2_300_000 });
  });
});
