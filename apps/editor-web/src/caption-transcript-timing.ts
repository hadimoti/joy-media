import {
  isCaptionTranscriptSourceV1,
  isValidPlaybackRate,
  type CaptionDocumentV1,
  type CaptionTranscriptSourceV1,
  type CaptionWordV1,
  type JoyProjectV1,
  type SpikeProject,
  type VideoClip,
} from '@joy-media/project-schema';

/** A selected media clip takes precedence even when the playhead is elsewhere. */
export function selectTranscriptSource<T extends { readonly id: string }>(
  candidates: readonly { readonly clip: T; readonly audible: boolean; readonly root?: boolean }[],
  selectedIds: readonly string[],
  activeVideo: T | undefined,
  activeAudio: T | undefined,
): T | undefined {
  const selectedCandidates = candidates.filter(({ clip }) => selectedIds.includes(clip.id));
  const selected = selectedCandidates.find(({ audible }) => audible);
  if (selected !== undefined) {
    if (selected.root === false) throw new Error('Transcription does not support nested clips.');
    return selected.clip;
  }
  if (selectedCandidates.length > 0)
    throw new Error('The selected media track is muted or disabled.');
  return activeVideo ?? activeAudio;
}

/** Refuse to replace existing content whose safe merge with a transcript is unknown. */
export function assertTranscriptTarget(
  existing: CaptionDocumentV1 | undefined,
  documentId: string,
  language: string,
): asserts existing is CaptionDocumentV1 {
  if (existing === undefined) throw new Error('The caption document no longer exists.');
  if (existing.id !== documentId)
    throw new Error('The caption document does not match the target.');
  if (
    existing.segments.length > 0 ||
    Object.keys(existing.words).length > 0 ||
    existing.speakers.length > 0 ||
    existing.provenance !== undefined ||
    existing.transcriptSource !== undefined
  ) {
    throw new Error(
      'Choose an empty caption track for transcription; existing captions were not changed.',
    );
  }
  const expectedDirection = language === 'fa-IR' ? 'rtl' : language === 'en-US' ? 'ltr' : undefined;
  if (
    expectedDirection !== undefined &&
    existing.direction !== 'auto' &&
    existing.direction !== expectedDirection
  ) {
    throw new Error(
      `This track has ${existing.direction.toUpperCase()} direction, which conflicts with ${language} transcription. Choose a matching caption track.`,
    );
  }
}

/** Populate only an empty target, retaining its unrecognized fields and presentation settings. */
export function prepareTranscriptInsertion(
  existing: CaptionDocumentV1 | undefined,
  transcript: CaptionDocumentV1,
): CaptionDocumentV1 {
  assertTranscriptTarget(existing, transcript.id, transcript.language);
  return {
    ...existing,
    language: transcript.language,
    speakers: transcript.speakers,
    words: transcript.words,
    segments: transcript.segments,
    ...(transcript.provenance === undefined ? {} : { provenance: transcript.provenance }),
    ...(transcript.transcriptSource === undefined
      ? {}
      : { transcriptSource: transcript.transcriptSource }),
  };
}

/** Reject an asynchronous transcript if any editor project state changed while it ran. */
export function captureTranscriptProjectState(session: {
  readonly timelineProject: object;
  readonly visualProject: object;
}): () => boolean {
  const timeline = session.timelineProject;
  const visual = session.visualProject;
  return () => session.timelineProject === timeline && session.visualProject === visual;
}

export interface TranscriptPlacement {
  /** Where the media clip starts on the timeline, minus where the caption layer starts. */
  readonly offsetUs: number;
  /** Where the clip starts inside its source file. */
  readonly sourceInUs: number;
  /** How long the clip plays on the timeline. */
  readonly durationUs: number;
  /** Playback speed of the clip (1 = normal). A frozen clip (0) is treated as normal speed. */
  readonly playbackRate?: number;
}

interface TranscriptSourceInput {
  readonly projectId: string;
  readonly controlPlaneProjectId: string;
  readonly timeline: SpikeProject;
  readonly visual: JoyProjectV1;
  readonly documentId: string;
  readonly media: VideoClip & { readonly compositionPath?: readonly string[] };
}

export interface CapturedTranscriptSource {
  readonly editorProjectId: string;
  readonly timelineProjectId: string;
  readonly visualProjectId: string;
  readonly controlPlaneProjectId: string;
  readonly compositionId: string;
  readonly documentId: string;
  readonly media: CaptionTranscriptSourceV1['media'];
  readonly caption: CaptionTranscriptSourceV1['caption'];
  readonly placement: TranscriptPlacement;
  readonly fragments?: readonly VideoClip[];
}

/** Capture only a uniquely addressable, forward, linear root clip and caption lane. */
export function captureTranscriptSource(input: TranscriptSourceInput): CapturedTranscriptSource {
  const { timeline, visual, documentId, media } = input;
  const root = timeline.compositions[timeline.rootCompositionId];
  const visualRoot = visual.compositions[visual.rootCompositionId];
  if (
    !input.projectId ||
    !input.controlPlaneProjectId ||
    !root ||
    !visualRoot ||
    root.id !== visualRoot.id ||
    timeline.rootCompositionId !== visual.rootCompositionId
  )
    throw new Error('The transcription project or main composition is unavailable.');
  if (
    media.compositionPath !== undefined &&
    (media.compositionPath.length !== 1 || media.compositionPath[0] !== media.id)
  )
    throw new Error('Transcription source association does not support nested clips.');

  const mediaMatches = Object.values(timeline.compositions).flatMap((composition) =>
    composition.tracks.flatMap((track) =>
      track.clips
        .filter((clip) => clip.id === media.id)
        .map((clip) => ({ composition, track, clip })),
    ),
  );
  const match = mediaMatches[0];
  if (
    mediaMatches.length !== 1 ||
    !match ||
    match.composition.id !== root.id ||
    match.clip.kind !== 'video'
  )
    throw new Error('The transcription media clip is missing or ambiguous.');
  const clip = match.clip;
  const rate = clip.playbackRate ?? 1;
  const selectedMatches =
    clip.id === media.id &&
    clip.assetId === media.assetId &&
    clip.startUs === media.startUs &&
    clip.durationUs === media.durationUs &&
    clip.sourceInUs === media.sourceInUs &&
    (media.playbackRate ?? 1) === rate &&
    (media.reversed ?? false) === (clip.reversed ?? false) &&
    sameSnapshot(media.timeRemap, clip.timeRemap);
  const sourceEndUs = Math.round(clip.sourceInUs + clip.durationUs * rate);
  if (
    !selectedMatches ||
    clip.reversed === true ||
    clip.timeRemap !== undefined ||
    !isValidPlaybackRate(rate) ||
    rate === 0 ||
    !Number.isSafeInteger(clip.startUs) ||
    clip.startUs < 0 ||
    !Number.isSafeInteger(clip.durationUs) ||
    clip.durationUs <= 0 ||
    !Number.isSafeInteger(clip.startUs + clip.durationUs) ||
    !Number.isSafeInteger(clip.sourceInUs) ||
    clip.sourceInUs < 0 ||
    !Number.isSafeInteger(sourceEndUs) ||
    sourceEndUs <= clip.sourceInUs
  )
    throw new Error(
      'Transcription requires a forward media clip with a valid linear source range.',
    );
  const asset = visual.assets[clip.assetId];
  if (!asset || asset.id !== clip.assetId || (asset.kind !== 'video' && asset.kind !== 'audio'))
    throw new Error('The transcription source asset is unavailable.');

  const captions = Object.values(visual.compositions).flatMap((composition) =>
    composition.tracks.flatMap((track) =>
      track.clips
        .filter(
          (candidate) => candidate.kind === 'caption' && candidate.captionDocumentId === documentId,
        )
        .map((candidate) => ({ composition, track, clip: candidate })),
    ),
  );
  const caption = captions[0];
  if (
    captions.length !== 1 ||
    !caption ||
    caption.composition.id !== visualRoot.id ||
    caption.clip.kind !== 'caption'
  )
    throw new Error('The caption document needs one unambiguous main-timeline placement.');
  const visualClipCount = Object.values(visual.compositions).reduce(
    (count, composition) =>
      count +
      composition.tracks.reduce(
        (total, track) =>
          total + track.clips.filter((candidate) => candidate.id === caption.clip.id).length,
        0,
      ),
    0,
  );
  if (visualClipCount !== 1) throw new Error('The caption clip identity is ambiguous.');
  const captionMatches = Object.values(timeline.compositions).flatMap((composition) =>
    composition.tracks.flatMap((track) =>
      track.clips
        .filter((candidate) => candidate.id === caption.clip.id)
        .map((candidate) => ({ composition, track, clip: candidate })),
    ),
  );
  const classic = captionMatches[0];
  if (
    captionMatches.length !== 1 ||
    !classic ||
    classic.composition.id !== root.id ||
    classic.clip.kind !== 'video' ||
    classic.clip.assetId !== 'joy-caption-layer' ||
    classic.clip.sourceInUs !== 0 ||
    (classic.clip.playbackRate ?? 1) !== 1 ||
    classic.clip.reversed === true ||
    classic.clip.timeRemap !== undefined ||
    classic.clip.startUs !== caption.clip.startUs ||
    classic.clip.durationUs !== caption.clip.durationUs ||
    !Number.isSafeInteger(caption.clip.startUs) ||
    caption.clip.startUs < 0 ||
    !Number.isSafeInteger(caption.clip.durationUs) ||
    caption.clip.durationUs <= 0 ||
    !Number.isSafeInteger(caption.clip.startUs + caption.clip.durationUs)
  )
    throw new Error('The caption placement is missing, ambiguous, or out of sync.');

  return {
    editorProjectId: input.projectId,
    timelineProjectId: timeline.id,
    visualProjectId: visual.id,
    controlPlaneProjectId: input.controlPlaneProjectId,
    compositionId: root.id,
    documentId,
    media: copyJson({
      trackId: match.track.id,
      clip,
      sourceEndUs,
      asset: {
        id: asset.id,
        kind: asset.kind,
        ...(asset.sha256 === undefined ? {} : { sha256: asset.sha256 }),
        ...(asset.bytes === undefined ? {} : { bytes: asset.bytes }),
        ...(asset.originalIdentity === undefined
          ? {}
          : { originalIdentity: asset.originalIdentity }),
      },
    }),
    caption: copyJson({
      visualTrackId: caption.track.id,
      timelineTrackId: classic.track.id,
      visualClip: caption.clip,
      timelineClip: classic.clip,
    }),
    placement: {
      offsetUs: clip.startUs - caption.clip.startUs,
      sourceInUs: clip.sourceInUs,
      durationUs: clip.durationUs,
      playbackRate: rate,
    },
  };
}

/** Expand only an exact two-clip, contiguous 1x run of the selected root source. */
export function captureContiguousTranscriptSource(
  input: TranscriptSourceInput,
): CapturedTranscriptSource {
  const selected = captureTranscriptSource(input);
  const track = input.timeline.compositions[selected.compositionId]?.tracks.find(
    (item) => item.id === selected.media.trackId,
  );
  if (!track || track.clips.length !== 2) return selected;
  const [left, right] = track.clips;
  if (
    !left ||
    !right ||
    left.kind !== 'video' ||
    right.kind !== 'video' ||
    left.assetId !== right.assetId ||
    left.assetId !== input.media.assetId ||
    left.startUs + left.durationUs !== right.startUs ||
    left.sourceInUs + left.durationUs !== right.sourceInUs ||
    (left.playbackRate ?? 1) !== 1 ||
    (right.playbackRate ?? 1) !== 1 ||
    left.reversed === true ||
    right.reversed === true ||
    left.timeRemap !== undefined ||
    right.timeRemap !== undefined ||
    track.locked === true ||
    (input.timeline.linkGroups?.length ?? 0) > 0 ||
    (input.visual.linkGroups?.length ?? 0) > 0
  )
    return selected;
  const first = captureTranscriptSource({ ...input, media: left });
  const second = captureTranscriptSource({ ...input, media: right });
  if (
    first.media.trackId !== second.media.trackId ||
    !sameSnapshot(first.caption, second.caption) ||
    !sameSnapshot(first.media.asset, second.media.asset)
  )
    throw new Error('The contiguous transcript source changed.');
  const durationUs = left.durationUs + right.durationUs;
  if (
    !Number.isSafeInteger(durationUs) ||
    !Number.isSafeInteger(right.sourceInUs + right.durationUs)
  )
    throw new Error('The contiguous transcript source is invalid.');
  return {
    ...first,
    media: {
      ...first.media,
      clip: { ...left, durationUs },
      sourceEndUs: right.sourceInUs + right.durationUs,
    },
    placement: { ...first.placement, durationUs },
    fragments: copyJson([left, right]),
  };
}

/** Bind retained source-time words to the actual placed caption words and cues. */
export function createTranscriptSourceAssociation(
  source: CapturedTranscriptSource,
  original: CaptionDocumentV1,
  placed: CaptionDocumentV1,
  workerSource?: CaptionTranscriptSourceV1['workerSource'],
): CaptionTranscriptSourceV1 {
  if (
    original.id !== source.documentId ||
    placed.id !== source.documentId ||
    original.language !== placed.language
  )
    throw new Error('The transcript does not match its caption document.');
  const sourceWords = Object.fromEntries(
    Object.keys(placed.words).map((id) => [id, original.words[id]]),
  );
  const result = copyJson({
    version: source.fragments === undefined ? (1 as const) : (2 as const),
    sourceBytes: 'unverified' as const,
    ...(source.fragments === undefined ? {} : { fragments: source.fragments }),
    ...(workerSource === undefined ? {} : { workerSource }),
    editorProjectId: source.editorProjectId,
    timelineProjectId: source.timelineProjectId,
    visualProjectId: source.visualProjectId,
    controlPlaneProjectId: source.controlPlaneProjectId,
    compositionId: source.compositionId,
    documentId: source.documentId,
    media: source.media,
    caption: source.caption,
    language: placed.language,
    speakers: placed.speakers,
    sourceWords,
    placedWords: placed.words,
    placedSegments: placed.segments,
  });
  if (!isCaptionTranscriptSourceV1(result))
    throw new Error('The transcript words do not fit the source and caption placement.');
  return result;
}

/** Matching metadata cannot prove worker input bytes; there is deliberately no safe/ready result. */
export function transcriptSourceStatus(
  input: Omit<TranscriptSourceInput, 'media'>,
): 'missing' | 'stale' | 'source-unverified' {
  const document = input.visual.captionDocuments[input.documentId];
  if (document?.transcriptSource === undefined) return 'missing';
  if (document.id !== input.documentId) return 'stale';
  const association = document.transcriptSource;
  if (!isCaptionTranscriptSourceV1(association)) return 'stale';
  try {
    const fragments = association.version === 2 ? association.fragments : [association.media.clip];
    if (fragments === undefined || fragments.length === 0) return 'stale';
    const current = captureTranscriptSource({ ...input, media: fragments[0]! });
    if (
      association.editorProjectId !== current.editorProjectId ||
      association.timelineProjectId !== current.timelineProjectId ||
      association.visualProjectId !== current.visualProjectId ||
      association.controlPlaneProjectId !== current.controlPlaneProjectId ||
      association.compositionId !== current.compositionId ||
      association.documentId !== current.documentId ||
      association.media.trackId !== current.media.trackId ||
      !sameSnapshot(association.media.asset, current.media.asset) ||
      (association.version === 1 && !sameSnapshot(association.media, current.media)) ||
      !sameSnapshot(association.caption, current.caption) ||
      association.language !== document.language ||
      !sameSnapshot(association.speakers, document.speakers) ||
      !sameSnapshot(association.placedWords, document.words) ||
      !sameSnapshot(association.placedSegments, document.segments)
    )
      return 'stale';
    if (association.version === 2) {
      const track = input.timeline.compositions[current.compositionId]?.tracks.find(
        (item) => item.id === association.media.trackId,
      );
      if (!track || !sameSnapshot(track.clips, fragments)) return 'stale';
      for (const fragment of fragments) {
        const bound = captureTranscriptSource({ ...input, media: fragment });
        if (
          bound.media.trackId !== association.media.trackId ||
          !sameSnapshot(bound.media.clip, fragment) ||
          !sameSnapshot(bound.media.asset, association.media.asset) ||
          !sameSnapshot(bound.caption, association.caption)
        )
          return 'stale';
      }
    }
    return 'source-unverified';
  } catch {
    return 'stale';
  }
}

function copyJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function sameSnapshot(left: unknown, right: unknown): boolean {
  const canonical = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(canonical);
    if (value !== null && typeof value === 'object') {
      const record = value as Record<string, unknown>;
      return Object.fromEntries(
        Object.keys(record)
          .sort()
          .map((key) => [key, canonical(record[key])]),
      );
    }
    return value;
  };
  return JSON.stringify(canonical(left)) === JSON.stringify(canonical(right));
}

/**
 * A transcript is timed from the start of the source file. The caption document is timed from the start of its
 * caption layer, so the words are moved to where the clip plays: trimmed-off speech is dropped and a sped-up clip
 * is squeezed, so each cue lands on the picture it belongs to.
 */
export function placeTranscriptOnTimeline(
  document: CaptionDocumentV1,
  placement: TranscriptPlacement,
): CaptionDocumentV1 {
  const rate =
    placement.playbackRate !== undefined && placement.playbackRate > 0 ? placement.playbackRate : 1;
  const sourceOutUs = Math.round(placement.sourceInUs + placement.durationUs * rate);
  const map = (sourceUs: number): number =>
    Math.round(placement.offsetUs + (sourceUs - placement.sourceInUs) / rate);

  const words: Record<string, CaptionWordV1> = {};
  for (const [id, word] of Object.entries(document.words)) {
    const sourceStartUs = Math.max(word.startUs, placement.sourceInUs);
    const sourceEndUs = Math.min(word.endUs, sourceOutUs);
    if (sourceEndUs <= sourceStartUs) continue;
    const startUs = map(sourceStartUs);
    const endUs = map(sourceEndUs);
    // A sub-microsecond mapped interval cannot be represented without inventing time.
    if (endUs <= startUs) continue;
    words[id] = { ...word, startUs, endUs };
  }

  const segments = document.segments.flatMap((segment) => {
    const wordIds = segment.wordIds.filter((id) => words[id] !== undefined);
    if (wordIds.length === 0) return [];
    const kept = wordIds.map((id) => words[id]!);
    return [
      {
        ...segment,
        wordIds,
        startUs: Math.min(...kept.map((word) => word.startUs)),
        endUs: Math.max(...kept.map((word) => word.endUs)),
      },
    ];
  });

  return { ...document, words, segments };
}
