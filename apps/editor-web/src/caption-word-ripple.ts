import { applyTransaction, type CommandTransaction } from '@joy-media/commands';
import { rippleDelete, splitCommand } from '@joy-media/timeline-engine';
import type {
  JoyProjectV1,
  SpikeProject,
  JsonValue,
  CaptionDocumentV1,
  VideoClip,
} from '@joy-media/project-schema';
import { transcriptSourceStatus } from './caption-transcript-timing.js';
import { mediaControllerIdFor } from './media-project.js';
import { bindClipToObject, writeClipMediaKind } from './sticker-bindings.js';

/** The word may cross exactly one timeline and source-contiguous same-original boundary. */
function wordFragmentSelection(
  fragments: readonly VideoClip[],
  start: number,
  end: number,
): { index: number; crossing: boolean } | undefined {
  const index = fragments.findIndex(
    (fragment) => start > fragment.startUs && start < fragment.startUs + fragment.durationUs,
  );
  const left = fragments[index];
  if (!left || end <= start) return undefined;
  if (end < left.startUs + left.durationUs) return { index, crossing: false };
  const right = fragments[index + 1];
  if (
    right &&
    end > right.startUs &&
    end < right.startUs + right.durationUs &&
    left.startUs + left.durationUs === right.startUs &&
    left.sourceInUs + left.durationUs === right.sourceInUs &&
    left.assetId === right.assetId
  )
    return { index, crossing: true };
  return undefined;
}

/** Word-level constraints shared with the picker; full timeline guards still run at commit. */
export function eligibleCaptionWordIds(document: CaptionDocumentV1): ReadonlySet<string> {
  const eligible = new Set<string>();
  const source = document.transcriptSource;
  if (!source || document.segments.some((segment) => segment.textOverride !== undefined))
    return eligible;
  const counts = new Map<string, number>();
  for (const segment of document.segments)
    for (const id of segment.wordIds) counts.set(id, (counts.get(id) ?? 0) + 1);
  const words = Object.values(document.words).sort(
    (a, b) => a.startUs - b.startUs || a.endUs - b.endUs,
  );
  if (counts.size !== words.length || words.some((word) => counts.get(word.id) !== 1))
    return eligible;
  let previousEnd = -1;
  const prefixEnds = words.map((word) => {
    const old = previousEnd;
    previousEnd = Math.max(previousEnd, word.endUs);
    return old;
  });
  let nextStart = Infinity;
  const suffixStarts = words.map(() => Infinity);
  for (let i = words.length - 1; i >= 0; i--) {
    suffixStarts[i] = nextStart;
    nextStart = Math.min(nextStart, words[i]!.startUs);
  }
  const fragments = source.version === 2 ? (source.fragments ?? []) : [source.media.clip];
  const caption = source.caption.visualClip;
  words.forEach((word, index) => {
    const start = caption.startUs + word.startUs;
    const end = caption.startUs + word.endUs;
    if (
      Number.isSafeInteger(start) &&
      Number.isSafeInteger(end) &&
      end > start &&
      wordFragmentSelection(fragments, start, end) !== undefined &&
      start >= caption.startUs &&
      end < caption.startUs + caption.durationUs &&
      prefixEnds[index]! <= word.startUs &&
      suffixStarts[index]! >= word.endUs
    )
      eligible.add(word.id);
  });
  return eligible;
}

function containsClipReference(value: JsonValue, clipId: string): boolean {
  const pending: JsonValue[] = [value];
  while (pending.length) {
    const next = pending.pop();
    if (next === clipId) return true;
    if (Array.isArray(next)) pending.push(...next);
    else if (next !== null && typeof next === 'object') {
      for (const [key, child] of Object.entries(next)) {
        if (key === clipId) return true;
        pending.push(child);
      }
    }
  }
  return false;
}
const hasOnlyKeys = (value: object, keys: readonly string[]) =>
  Object.keys(value).every((key) => keys.includes(key));

/** Build only the single-media-clip case; refuse timelines needing broader ripple projection. */
export function buildCaptionWordRipple(input: {
  projectId: string;
  controlPlaneProjectId: string;
  timeline: SpikeProject;
  visual: JoyProjectV1;
  documentId: string;
  wordId: string;
  token: string;
}): { document: JoyProjectV1; timeline: CommandTransaction } {
  const fail = (): never => {
    throw new Error('This transcript or timeline cannot be trimmed safely.');
  };
  if (transcriptSourceStatus(input) !== 'source-unverified') return fail();
  const document = input.visual.captionDocuments[input.documentId];
  const source = document?.transcriptSource;
  const word = document?.words[input.wordId];
  if (!document || !source || !word || !source.workerSource) return fail();
  const composition = input.timeline.compositions[source.compositionId];
  const visualComposition = input.visual.compositions[source.compositionId];
  const mediaTrack = composition?.tracks.find((track) => track.id === source.media.trackId);
  const captionTrack = composition?.tracks.find(
    (track) => track.id === source.caption.timelineTrackId,
  );
  const visualTrack = visualComposition?.tracks.find(
    (track) => track.id === source.caption.visualTrackId,
  );
  const caption = source.caption.visualClip;
  const fragments = source.version === 2 ? source.fragments : [source.media.clip];
  if (
    !fragments ||
    fragments.length === 0 ||
    !composition ||
    !visualComposition ||
    !mediaTrack ||
    !captionTrack ||
    !visualTrack ||
    source.workerSource.assetId !== source.media.clip.assetId ||
    JSON.stringify(mediaTrack.clips) !== JSON.stringify(fragments) ||
    JSON.stringify(captionTrack.clips[0]) !== JSON.stringify(source.caption.timelineClip) ||
    JSON.stringify(visualTrack.clips[0]) !== JSON.stringify(caption) ||
    composition.tracks.some(
      (track) =>
        track.locked === true ||
        (track.id !== mediaTrack.id && track.id !== captionTrack.id && track.clips.length > 0),
    ) ||
    captionTrack.clips.length !== 1 ||
    visualTrack.locked ||
    visualTrack.clips.length !== 1 ||
    visualComposition.tracks.some(
      (track) => track.id !== visualTrack.id && track.clips.length > 0,
    ) ||
    (input.timeline.linkGroups?.length ?? 0) > 0 ||
    (input.visual.linkGroups?.length ?? 0) > 0 ||
    (input.visual.transitions?.length ?? 0) > 0 ||
    Object.keys(input.visual.propertyAnimations ?? {}).length > 0 ||
    Object.keys(input.visual.clipColorGrades ?? {}).length > 0 ||
    input.visual.markers.length > 0 ||
    (input.visual.audio?.effects.length ?? 0) > 0
  )
    return fail();
  const universal = input.visual.universalTimeline;
  const captionItem = universal?.items.find((candidate) => candidate.id === caption.id);
  const kindMap = input.visual.pluginData['joy.timelineElementKinds'];
  const objectMap = input.visual.pluginData['joy.clipObjects'];
  const mediaKindMap = input.visual.pluginData['joy.clipMediaKinds'];
  const kindBindings = kindMap as Readonly<Record<string, unknown>> | undefined;
  const objectBindings = objectMap as Readonly<Record<string, unknown>> | undefined;
  const mediaKindBindings = mediaKindMap as Readonly<Record<string, unknown>> | undefined;
  const mediaKind = input.visual.assets[source.media.clip.assetId]?.kind;
  const ids = new Set(fragments.map((clip) => clip.id));
  const audioClips = input.visual.audio?.clips ?? {};
  // Classic split materializes these neutral rows; anything authored still needs wider projection.
  if (
    Object.entries(audioClips).some(
      ([id, audio]) =>
        !fragments.some((clip) => clip.id === id) ||
        !hasOnlyKeys(audio, ['gain', 'pan', 'mute', 'solo']) ||
        audio.gain !== 1 ||
        audio.pan !== 0 ||
        audio.mute !== false ||
        audio.solo !== false,
    )
  )
    return fail();

  const mediaItems = universal?.items.filter((candidate) => ids.has(candidate.id)) ?? [];
  if (
    !universal ||
    (mediaItems.length !== 0 && mediaItems.length !== fragments.length) ||
    universal.items.length !== mediaItems.length + 1 ||
    !captionItem ||
    captionItem.compositionId !== source.compositionId ||
    captionItem.trackId !== captionTrack.id ||
    captionItem.elementKind !== 'caption' ||
    captionItem.startUs !== caption.startUs ||
    captionItem.durationUs !== caption.durationUs ||
    !hasOnlyKeys(captionItem, [
      'id',
      'compositionId',
      'trackId',
      'elementKind',
      'startUs',
      'durationUs',
      'source',
      'withinTrackOrder',
    ]) ||
    captionItem.source.kind !== 'caption' ||
    captionItem.source.id !== input.documentId ||
    !kindMap ||
    typeof kindMap !== 'object' ||
    Array.isArray(kindMap) ||
    kindBindings?.[caption.id] !== 'caption' ||
    !objectMap ||
    typeof objectMap !== 'object' ||
    Array.isArray(objectMap) ||
    typeof objectBindings?.[caption.id] !== 'string' ||
    input.visual.visualObjects[objectBindings[caption.id] as string]?.kind !== 'null' ||
    Object.keys(objectBindings ?? {}).some((id) => id !== caption.id && !ids.has(id)) ||
    Object.keys(kindBindings ?? {}).some((id) => id !== caption.id && !ids.has(id)) ||
    (mediaKindMap !== undefined &&
      (!mediaKindMap ||
        typeof mediaKindMap !== 'object' ||
        Array.isArray(mediaKindMap) ||
        Object.keys(mediaKindBindings ?? {}).some((id) => !ids.has(id))))
  )
    return fail();
  const knownControllers = new Set<string>([objectBindings[caption.id] as string]);
  for (const fragment of fragments) {
    if (
      !hasOnlyKeys(fragment, [
        'id',
        'kind',
        'assetId',
        'startUs',
        'durationUs',
        'sourceInUs',
        'playbackRate',
        'reversed',
        'timeRemap',
      ]) ||
      (fragment.playbackRate ?? 1) !== 1 ||
      fragment.reversed ||
      fragment.timeRemap !== undefined ||
      Object.entries(input.visual.pluginData).some(
        ([key, value]) =>
          key !== 'joy.timelineElementKinds' &&
          key !== 'joy.clipObjects' &&
          key !== 'joy.clipMediaKinds' &&
          containsClipReference(value, fragment.id),
      )
    )
      return fail();
    const mediaItem = universal.items.find((candidate) => candidate.id === fragment.id);
    if (
      (kindBindings?.[fragment.id] !== undefined && kindBindings[fragment.id] !== mediaKind) ||
      (mediaItem !== undefined &&
        (!hasOnlyKeys(mediaItem, [
          'id',
          'compositionId',
          'trackId',
          'elementKind',
          'startUs',
          'durationUs',
          'source',
          'sourceInUs',
          'withinTrackOrder',
        ]) ||
          mediaItem.compositionId !== composition.id ||
          mediaItem.trackId !== mediaTrack.id ||
          mediaItem.elementKind !== mediaKind ||
          mediaItem.startUs !== fragment.startUs ||
          mediaItem.durationUs !== fragment.durationUs ||
          mediaItem.source.kind !== 'asset' ||
          mediaItem.source.id !== fragment.assetId ||
          (mediaItem.sourceInUs ?? fragment.sourceInUs) !== fragment.sourceInUs))
    )
      return fail();
    const controllerId = objectBindings?.[fragment.id];
    const controller =
      typeof controllerId === 'string' ? input.visual.visualObjects[controllerId] : undefined;
    if (controllerId !== undefined || mediaKindMap !== undefined) {
      const canonicalController = mediaControllerIdFor(fragment.id);
      // Classic split may deliberately share the first clip's original controller and omit a derived kind.
      const sharedController = mediaControllerIdFor(fragments[0]!.id);
      if (
        typeof controllerId !== 'string' ||
        (controllerId !== canonicalController && controllerId !== sharedController) ||
        !controller ||
        controller.id !== controllerId ||
        controller.kind !== 'null' ||
        controller.assetId !== fragment.assetId ||
        !hasOnlyKeys(controller, ['id', 'kind', 'assetId', 'transform']) ||
        (mediaKind !== 'audio' && mediaKind !== 'video') ||
        (mediaKindBindings?.[fragment.id] !== mediaKind &&
          !(
            controllerId === sharedController &&
            fragment.id !== fragments[0]!.id &&
            mediaKindBindings?.[fragment.id] === undefined
          ))
      )
        return fail();
      const transform = controller.transform;
      if (
        !hasOnlyKeys(transform, ['x', 'y', 'scaleX', 'scaleY', 'rotationDeg', 'opacity', 'crop']) ||
        !hasOnlyKeys(transform.crop, ['left', 'top', 'right', 'bottom']) ||
        ![
          transform.x,
          transform.y,
          transform.scaleX,
          transform.scaleY,
          transform.rotationDeg,
          transform.opacity,
          transform.crop.left,
          transform.crop.top,
          transform.crop.right,
          transform.crop.bottom,
        ].every(Number.isFinite) ||
        Object.entries(input.visual.pluginData).some(
          ([key, value]) =>
            key !== 'joy.clipObjects' &&
            key !== 'joy.clipMediaKinds' &&
            key !== 'joy.timelineElementKinds' &&
            containsClipReference(value, controllerId),
        )
      )
        return fail();
      knownControllers.add(controllerId);
    }
  }
  if (Object.keys(input.visual.visualObjects).some((id) => !knownControllers.has(id)))
    return fail();
  const start = caption.startUs + word.startUs;
  const end = caption.startUs + word.endUs;
  const duration = end - start;
  if (!eligibleCaptionWordIds(document).has(word.id)) return fail();
  const selection = wordFragmentSelection(fragments, start, end);
  if (!selection) return fail();
  const selectedIndex = selection.index;
  const clip = fragments[selectedIndex]!;
  const controllerId = objectBindings?.[clip.id];
  const mediaController =
    typeof controllerId === 'string' ? input.visual.visualObjects[controllerId] : undefined;
  const words = Object.values(document.words);
  const newWords = Object.fromEntries(
    words
      .filter((candidate) => candidate.id !== word.id)
      .map((candidate) => [
        candidate.id,
        candidate.startUs >= word.endUs
          ? {
              ...candidate,
              startUs: candidate.startUs - duration,
              endUs: candidate.endUs - duration,
            }
          : candidate,
      ]),
  );
  const segments = document.segments.flatMap((segment) => {
    const wordIds = segment.wordIds.filter((id) => id !== word.id);
    const kept = wordIds.map((id) => newWords[id]);
    if (kept.some((value) => value === undefined)) return fail();
    return kept.length === 0
      ? []
      : [
          {
            ...segment,
            wordIds,
            startUs: Math.min(...kept.map((value) => value!.startUs)),
            endUs: Math.max(...kept.map((value) => value!.endUs)),
          },
        ];
  });
  const { [word.id]: _removedSourceWord, ...sourceWords } = source.sourceWords;
  const firstId = `word-cut-${input.token}-middle`;
  const lastId = `word-cut-${input.token}-right`;
  let timeline: CommandTransaction;
  if (selection.crossing) {
    const next = fragments[selectedIndex + 1]!;
    timeline = {
      label: 'Trim transcript word',
      commands: [
        {
          type: 'timeline.trimClipEnd',
          payload: {
            compositionId: composition.id,
            trackId: mediaTrack.id,
            clipId: clip.id,
            newEndUs: start,
          },
        },
        {
          type: 'timeline.trimClipStart',
          payload: {
            compositionId: composition.id,
            trackId: mediaTrack.id,
            clipId: next.id,
            newStartUs: end,
          },
        },
        ...fragments.slice(selectedIndex + 1).map((fragment) => ({
          type: 'timeline.moveClip' as const,
          payload: {
            compositionId: composition.id,
            trackId: mediaTrack.id,
            clipId: fragment.id,
            newStartUs: fragment.id === next.id ? start : fragment.startUs - duration,
          },
        })),
        {
          type: 'timeline.trimClipEnd',
          payload: {
            compositionId: composition.id,
            trackId: captionTrack.id,
            clipId: caption.id,
            newEndUs: caption.startUs + caption.durationUs - duration,
          },
        },
      ],
    };
  } else {
    const split: CommandTransaction = {
      label: 'Trim transcript word',
      commands: [
        splitCommand(composition.id, mediaTrack.id, clip.id, start, firstId),
        splitCommand(composition.id, mediaTrack.id, firstId, end, lastId),
      ],
    };
    const afterSplit = applyTransaction(input.timeline, split).project;
    const splitClips = afterSplit.compositions[composition.id]!.tracks.find(
      (track) => track.id === mediaTrack.id,
    )!.clips;
    const ripple = rippleDelete(composition.id, mediaTrack.id, splitClips, firstId);
    timeline = {
      label: split.label,
      commands: [
        ...split.commands,
        ...ripple.commands,
        {
          type: 'timeline.trimClipEnd',
          payload: {
            compositionId: composition.id,
            trackId: captionTrack.id,
            clipId: caption.id,
            newEndUs: caption.startUs + caption.durationUs - duration,
          },
        },
      ],
    };
  }
  const editedTimeline = applyTransaction(input.timeline, timeline).project;
  const edited = editedTimeline.compositions[composition.id];
  const mediaClips = edited?.tracks.find((track) => track.id === mediaTrack.id)?.clips;
  const captionClips = edited?.tracks.find((track) => track.id === captionTrack.id)?.clips;
  const left = mediaClips?.[selectedIndex];
  const right = mediaClips?.[selectedIndex + 1];
  const editedCaption = captionClips?.[0];
  const expectedRight = selection.crossing ? fragments[selectedIndex + 1]! : clip;
  const expectedRightId = selection.crossing ? expectedRight.id : lastId;
  const expectedRightEnd = expectedRight.startUs + expectedRight.durationUs;
  const expectedRightSourceIn = expectedRight.sourceInUs + end - expectedRight.startUs;
  if (
    mediaClips?.length !== fragments.length + (selection.crossing ? 0 : 1) ||
    left?.kind !== 'video' ||
    left.id !== clip.id ||
    left.startUs !== clip.startUs ||
    left.durationUs !== start - clip.startUs ||
    left.sourceInUs !== clip.sourceInUs ||
    right?.kind !== 'video' ||
    right.id !== expectedRightId ||
    right.startUs !== start ||
    right.durationUs !== expectedRightEnd - end ||
    right.sourceInUs !== expectedRightSourceIn ||
    captionClips?.length !== 1 ||
    editedCaption?.kind !== 'video' ||
    editedCaption.id !== caption.id ||
    editedCaption.startUs !== caption.startUs ||
    editedCaption.durationUs !== caption.durationUs - duration ||
    editedCaption.sourceInUs !== source.caption.timelineClip.sourceInUs
  )
    return fail();
  for (let index = 0; index < fragments.length; index++) {
    if (index === selectedIndex || (selection.crossing && index === selectedIndex + 1)) continue;
    const before = fragments[index]!;
    const after = mediaClips[index < selectedIndex || selection.crossing ? index : index + 1];
    if (
      !after ||
      JSON.stringify(after) !==
        JSON.stringify({
          ...before,
          startUs: before.startUs - (index > selectedIndex ? duration : 0),
        })
    )
      return fail();
  }
  if (mediaClips.some((fragment) => fragment.kind !== 'video')) return fail();
  const updatedCaption = { ...caption, durationUs: editedCaption.durationUs };
  const updatedSource = {
    ...source,
    version: 2 as const,
    fragments: mediaClips as typeof fragments,
    caption: { ...source.caption, visualClip: updatedCaption, timelineClip: editedCaption },
    sourceWords,
    placedWords: newWords,
    placedSegments: segments,
  };
  const updatedDocument = {
    ...document,
    words: newWords,
    segments,
    transcriptSource: updatedSource,
  };
  let visual: JoyProjectV1 = {
    ...input.visual,
    pluginData:
      selection.crossing || kindBindings?.[clip.id] === undefined
        ? input.visual.pluginData
        : {
            ...input.visual.pluginData,
            'joy.timelineElementKinds': {
              ...(kindBindings as Readonly<Record<string, JsonValue>>),
              [lastId]: kindBindings[clip.id] as string,
            },
          },
    captionDocuments: { ...input.visual.captionDocuments, [document.id]: updatedDocument },
    compositions: {
      ...input.visual.compositions,
      [visualComposition.id]: {
        ...visualComposition,
        tracks: visualComposition.tracks.map((track) =>
          track.id !== visualTrack.id
            ? track
            : {
                ...track,
                clips: track.clips.map((item) => (item.id !== caption.id ? item : updatedCaption)),
              },
        ),
      },
    },
    universalTimeline: {
      ...universal,
      items: universal.items.flatMap((item) => {
        if (item.id === caption.id) return [{ ...item, durationUs: editedCaption.durationUs }];
        const oldIndex = fragments.findIndex((fragment) => fragment.id === item.id);
        if (oldIndex < 0) return [item];
        if (oldIndex === selectedIndex && !selection.crossing)
          return [
            {
              ...item,
              startUs: left.startUs,
              durationUs: left.durationUs,
              sourceInUs: left.sourceInUs,
              withinTrackOrder: oldIndex,
            },
            {
              ...item,
              id: lastId,
              startUs: right.startUs,
              durationUs: right.durationUs,
              sourceInUs: right.sourceInUs,
              withinTrackOrder: oldIndex + 1,
            },
          ];
        const current =
          mediaClips[oldIndex < selectedIndex || selection.crossing ? oldIndex : oldIndex + 1]!;
        if (current.kind !== 'video') return fail();
        return [
          {
            ...item,
            startUs: current.startUs,
            durationUs: current.durationUs,
            sourceInUs: current.sourceInUs,
            withinTrackOrder:
              oldIndex < selectedIndex || selection.crossing ? oldIndex : oldIndex + 1,
          },
        ];
      }),
    },
  };
  const selectedAudio = audioClips[clip.id];
  if (!selection.crossing && input.visual.audio !== undefined && selectedAudio !== undefined) {
    visual = {
      ...visual,
      audio: {
        ...input.visual.audio,
        clips: { ...input.visual.audio.clips, [lastId]: { ...selectedAudio } },
      },
    };
  }
  if (
    !selection.crossing &&
    mediaController !== undefined &&
    (mediaKind === 'audio' || mediaKind === 'video')
  ) {
    const rightControllerId = mediaControllerIdFor(lastId);
    if (
      Object.hasOwn(visual.visualObjects, rightControllerId) ||
      objectBindings?.[lastId] !== undefined ||
      mediaKindBindings?.[lastId] !== undefined
    )
      return fail();
    visual = writeClipMediaKind(
      bindClipToObject(
        {
          ...visual,
          visualObjects: {
            ...visual.visualObjects,
            [rightControllerId]: { ...mediaController, id: rightControllerId },
          },
        },
        lastId,
        rightControllerId,
      ),
      lastId,
      mediaKind,
    );
  }
  if (
    transcriptSourceStatus({ ...input, timeline: editedTimeline, visual }) !== 'source-unverified'
  )
    return fail();
  return { document: visual, timeline };
}
