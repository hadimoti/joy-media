import {
  applyTransaction,
  CommandError,
  type AudioState,
  type CommandTransaction,
} from '@joy-media/commands';
import type { JoyProjectV1, JsonValue, SpikeProject } from '@joy-media/project-schema';
import { CLASSIC_CAPTION_KIND_MAP_KEY } from '@joy-media/project-schema';
import {
  removeClipPropertyAnimations,
  restoreClipPropertyAnimations,
} from '@joy-media/property-system';
import { ensureClipAudio, withProjectAudio } from './audio-session.js';
import { buildDerivedClipPresentation } from './speed-ramp.js';
import { captureTimelineClipState, shiftTimelineClipState } from './timeline-clip-clipboard.js';
import { readClipObjectMap, writeClipObjectMap } from './sticker-bindings.js';
import { textTemplateById } from './text-template-catalog.js';
import {
  readTimelineElementKindMap,
  TIMELINE_ELEMENT_KIND_PLUGIN_KEY,
  timelineElementKindForClip,
} from './timeline-element-kind.js';
import { canPlaceTimelineElement } from './timeline-track-family.js';
import {
  classicCaptionBinding,
  recordString,
  trimSourceAuthority,
} from './timeline-trim-authority.js';
import { updateUniversalTimelineForTransaction } from './universal-placement.js';

export interface TimelinePresentationPreparation {
  readonly project: JoyProjectV1;
  readonly audio: AudioState;
}

function findClip(project: SpikeProject, clipId: string) {
  return Object.values(project.compositions)
    .flatMap((composition) => composition.tracks)
    .flatMap((track) => track.clips)
    .find((clip) => clip.id === clipId);
}

function editableTextObjectIdForClip(project: JoyProjectV1, clipId: string): string | undefined {
  const sourceObjectId = readClipObjectMap(project)[clipId];
  const boundObject =
    sourceObjectId === undefined ? undefined : project.visualObjects[sourceObjectId];
  if (
    sourceObjectId === undefined ||
    boundObject?.kind !== 'text' ||
    boundObject.id !== sourceObjectId
  )
    return undefined;

  const rawKinds = project.pluginData[TIMELINE_ELEMENT_KIND_PLUGIN_KEY];
  const kinds =
    rawKinds !== null && typeof rawKinds === 'object' && !Array.isArray(rawKinds)
      ? (rawKinds as Record<string, unknown>)
      : undefined;
  if (rawKinds !== undefined && kinds === undefined) return undefined;
  const hasKind = kinds !== undefined && Object.hasOwn(kinds, clipId);
  const canonicalItems =
    project.universalTimeline?.items.filter((item) => item.id === clipId) ?? [];
  const canonicalTextBinding =
    canonicalItems.length === 1 &&
    canonicalItems[0]!.elementKind === 'text' &&
    canonicalItems[0]!.source.kind === 'object' &&
    canonicalItems[0]!.source.id === sourceObjectId;
  if (hasKind ? kinds![clipId] !== 'text' : !canonicalTextBinding) return undefined;
  return sourceObjectId;
}

function cloneEditableTextBinding(
  project: JoyProjectV1,
  sourceClipId: string,
  targetClipId: string,
  shiftUs: number,
): { readonly project: JoyProjectV1; readonly objectId?: string } {
  const sourceObjectId = editableTextObjectIdForClip(project, sourceClipId);
  if (sourceObjectId === undefined) return { project };

  const state = shiftTimelineClipState(captureTimelineClipState(project, sourceClipId), shiftUs);
  const source = state.object;
  if (source?.kind !== 'text' || source.id !== sourceObjectId) return { project };

  const baseId = `${source.id}-copy-${targetClipId}`;
  let objectId = baseId;
  let suffix = 2;
  while (
    Object.hasOwn(project.visualObjects, objectId) ||
    Object.values(project.visualObjects).some((candidate) => candidate.id === objectId)
  ) {
    objectId = `${baseId}-${suffix++}`;
  }
  const object = { ...source, id: objectId };
  let nextProject = writeClipObjectMap(
    { ...project, visualObjects: { ...project.visualObjects, [objectId]: object } },
    { ...readClipObjectMap(project), [targetClipId]: objectId },
  );
  nextProject = restoreClipPropertyAnimations(
    nextProject,
    state.animations.filter((animation) => animation.binding.ownerKind === 'visual-object'),
    { clipId: targetClipId, objectId },
  );
  const rawKinds = nextProject.pluginData[TIMELINE_ELEMENT_KIND_PLUGIN_KEY];
  if (
    rawKinds !== null &&
    typeof rawKinds === 'object' &&
    !Array.isArray(rawKinds) &&
    (rawKinds as Record<string, unknown>)[sourceClipId] === 'text'
  ) {
    nextProject = {
      ...nextProject,
      pluginData: {
        ...nextProject.pluginData,
        [TIMELINE_ELEMENT_KIND_PLUGIN_KEY]: {
          ...(rawKinds as Record<string, JsonValue>),
          [targetClipId]: 'text',
        },
      },
    };
  }
  return { project: nextProject, objectId };
}

function updateDuplicatedTextPlacement(
  project: JoyProjectV1,
  clipId: string,
  objectId: string,
): JoyProjectV1 {
  const document = project.universalTimeline;
  if (document === undefined) return project;
  let changed = false;
  const items = document.items.map((item) => {
    if (item.id !== clipId) return item;
    changed = true;
    return {
      ...item,
      elementKind: 'text' as const,
      source: { kind: 'object' as const, id: objectId },
    };
  });
  return changed
    ? {
        ...project,
        universalTimeline: { ...document, items },
        updatedAt: new Date().toISOString(),
      }
    : project;
}

function removeTimelineClipPresentation(
  project: JoyProjectV1,
  compositionId: string,
  clipId: string,
): JoyProjectV1 {
  let next = removeClipPropertyAnimations(project, clipId);

  const compositionsToClean = Object.entries(next.compositions).filter(
    ([id, composition]) =>
      (id === compositionId ||
        composition.tracks.some((track) => track.clips.some((clip) => clip.id === clipId))) &&
      composition.tracks.some((track) => track.clips.some((clip) => clip.id === clipId)),
  );
  if (compositionsToClean.length > 0) {
    const nextCompositions = { ...next.compositions };
    for (const [id, composition] of compositionsToClean) {
      nextCompositions[id] = {
        ...composition,
        tracks: composition.tracks.map((track) =>
          track.clips.some((clip) => clip.id === clipId)
            ? { ...track, clips: track.clips.filter((clip) => clip.id !== clipId) }
            : track,
        ),
      };
    }
    next = { ...next, compositions: nextCompositions };
  }

  const clipObjects = readClipObjectMap(next);
  const candidateObjectIds = new Set<string>();
  if (clipObjects[clipId] !== undefined) candidateObjectIds.add(clipObjects[clipId]);
  for (const item of next.universalTimeline?.items ?? []) {
    if (
      (item.id === clipId || item.id.startsWith(`${clipId}:object:`)) &&
      item.source.kind === 'object'
    ) {
      candidateObjectIds.add(item.source.id);
    }
  }
  if (candidateObjectIds.size > 0) {
    const remainingBindings = { ...clipObjects };
    delete remainingBindings[clipId];
    next = writeClipObjectMap(next, remainingBindings);

    let remainingObjects: Record<string, JoyProjectV1['visualObjects'][string]> | undefined;
    let remainingAnimations = next.propertyAnimations;
    for (const boundObjectId of candidateObjectIds) {
      const stillReferencedByClip = Object.values(remainingBindings).includes(boundObjectId);
      const stillReferencedByUniversal = (next.universalTimeline?.items ?? []).some(
        (item) =>
          item.id !== clipId &&
          !item.id.startsWith(`${clipId}:object:`) &&
          item.source.kind === 'object' &&
          item.source.id === boundObjectId,
      );
      const currentObjects = remainingObjects ?? next.visualObjects;
      if (
        !stillReferencedByClip &&
        !stillReferencedByUniversal &&
        Object.hasOwn(currentObjects, boundObjectId)
      ) {
        if (remainingObjects === undefined) remainingObjects = { ...next.visualObjects };
        delete remainingObjects[boundObjectId];
        if (remainingAnimations !== undefined) {
          const filteredEntries = Object.entries(remainingAnimations).filter(
            ([, animation]) =>
              !(
                animation.binding.ownerKind === 'visual-object' &&
                animation.binding.ownerId === boundObjectId
              ),
          );
          if (filteredEntries.length !== Object.keys(remainingAnimations).length) {
            remainingAnimations = Object.fromEntries(filteredEntries);
          }
        }
      }
    }
    if (remainingObjects !== undefined || remainingAnimations !== next.propertyAnimations) {
      next = {
        ...next,
        ...(remainingObjects === undefined ? {} : { visualObjects: remainingObjects }),
        ...(remainingAnimations === next.propertyAnimations
          ? {}
          : { propertyAnimations: remainingAnimations }),
      };
    }
  }

  if (next.universalTimeline !== undefined) {
    const filteredItems = next.universalTimeline.items.filter(
      (item) => item.id !== clipId && !item.id.startsWith(`${clipId}:object:`),
    );
    if (filteredItems.length !== next.universalTimeline.items.length) {
      next = {
        ...next,
        universalTimeline: { ...next.universalTimeline, items: filteredItems },
      };
    }
  }

  const rawKinds = next.pluginData[TIMELINE_ELEMENT_KIND_PLUGIN_KEY];
  if (
    rawKinds !== null &&
    typeof rawKinds === 'object' &&
    !Array.isArray(rawKinds) &&
    Object.hasOwn(rawKinds, clipId)
  ) {
    const remainingKinds: Record<string, JsonValue> = {
      ...(rawKinds as Record<string, JsonValue>),
    };
    delete remainingKinds[clipId];
    next = {
      ...next,
      pluginData: {
        ...next.pluginData,
        [TIMELINE_ELEMENT_KIND_PLUGIN_KEY]: remainingKinds,
      },
    };
  }

  return next;
}

/**
 * Reconciles orphaned text and HTML-scene presentations left behind in projects
 * where a timeline clip was removed without cleaning up its visual mirror clip,
 * binding, or visual object. Preserves undeclared external assets and live clips.
 */
export function pruneOrphanedTextPresentations(
  timeline: SpikeProject,
  visual: JoyProjectV1,
): JoyProjectV1 {
  const liveTimelineClipIds = new Set<string>();
  for (const composition of Object.values(timeline.compositions)) {
    for (const track of composition.tracks) {
      for (const clip of track.clips) liveTimelineClipIds.add(clip.id);
    }
  }
  const rawClipObjects = visual.pluginData['joy.clipObjects'];
  const explicitClipObjects =
    rawClipObjects !== null && typeof rawClipObjects === 'object' && !Array.isArray(rawClipObjects)
      ? (rawClipObjects as Readonly<Record<string, unknown>>)
      : {};
  const clipObjects = readClipObjectMap(visual);
  const rawKinds = visual.pluginData[TIMELINE_ELEMENT_KIND_PLUGIN_KEY];
  const kinds =
    rawKinds !== null && typeof rawKinds === 'object' && !Array.isArray(rawKinds)
      ? (rawKinds as Readonly<Record<string, unknown>>)
      : undefined;

  const orphaned: { readonly compositionId: string; readonly clipId: string }[] = [];
  const seenClipIds = new Set<string>();

  for (const [compositionId, composition] of Object.entries(visual.compositions)) {
    for (const track of composition.tracks) {
      for (const clip of track.clips) {
        if (clip.kind !== 'video' || liveTimelineClipIds.has(clip.id)) continue;
        const objectId = clipObjects[clip.id];
        const objectKind =
          objectId === undefined ? undefined : visual.visualObjects[objectId]?.kind;
        const isOrphanedBuiltinText =
          clip.assetId.startsWith('joy.text:') &&
          textTemplateById(clip.assetId.slice('joy.text:'.length)) !== undefined &&
          !Object.hasOwn(visual.assets, clip.assetId) &&
          (objectKind === 'text' || kinds?.[clip.id] === 'text');
        const isOrphanedHtmlScene =
          clip.assetId.startsWith('html-scene:') &&
          (visual.assets[clip.assetId] === undefined ||
            visual.assets[clip.assetId]?.kind === 'other') &&
          objectKind === 'html-scene';
        const isExplicitOrphanedOverlay =
          typeof explicitClipObjects[clip.id] === 'string' &&
          (objectKind === 'text' || objectKind === 'html-scene');
        if (!isOrphanedBuiltinText && !isOrphanedHtmlScene && !isExplicitOrphanedOverlay) continue;
        orphaned.push({ compositionId, clipId: clip.id });
        seenClipIds.add(clip.id);
      }
    }
  }

  // Also prune orphaned explicit bindings to deleted text / html-scene clips even
  // when their visual mirror clip was already removed (never touching implicit seed keys).
  for (const [clipId, rawObjectId] of Object.entries(explicitClipObjects)) {
    if (liveTimelineClipIds.has(clipId) || seenClipIds.has(clipId)) continue;
    if (typeof rawObjectId !== 'string') continue;
    if (
      (clipId === 'intro' && rawObjectId === 'intro-title') ||
      (clipId === 'product' && rawObjectId === 'product-image') ||
      (clipId === 'outro' && rawObjectId === 'outro-shape')
    )
      continue;
    const objectKind = visual.visualObjects[rawObjectId]?.kind;
    if (objectKind !== 'text' && objectKind !== 'html-scene') continue;
    orphaned.push({ compositionId: visual.rootCompositionId, clipId });
    seenClipIds.add(clipId);
  }

  if (orphaned.length === 0) return visual;

  let next = visual;
  for (const entry of orphaned) {
    next = removeTimelineClipPresentation(next, entry.compositionId, entry.clipId);
  }
  return next;
}

/** Keep the saved cue clip aligned with each step of a Classic caption edit. */
function updateClassicCaptionPlacement(
  project: JoyProjectV1,
  timeline: SpikeProject,
  edit: {
    readonly compositionId: string;
    readonly sourceTrackId: string;
    readonly targetTrackId: string;
    readonly clipId: string;
  } & ({ readonly newStartUs: number } | { readonly newEndUs: number }),
): JoyProjectV1 {
  if (recordString(project.pluginData[CLASSIC_CAPTION_KIND_MAP_KEY], edit.clipId) !== 'caption')
    return project;
  const composition = timeline.compositions[edit.compositionId];
  const track = composition?.tracks.find((candidate) => candidate.id === edit.sourceTrackId);
  const targetTrack = composition?.tracks.find((candidate) => candidate.id === edit.targetTrackId);
  const clip = track?.clips.find((candidate) => candidate.id === edit.clipId);
  if (clip === undefined || clip.kind !== 'video')
    throw new RangeError('Classic CC edit does not match its saved caption placement.');
  const elementKinds = readTimelineElementKindMap(project);
  if (
    track === undefined ||
    targetTrack === undefined ||
    !canPlaceTimelineElement('caption', track, elementKinds) ||
    !canPlaceTimelineElement('caption', targetTrack, elementKinds)
  )
    throw new CommandError(
      'COMMAND_VALIDATION_UNSUPPORTED',
      'Classic CC captions can only move between visual timeline rows.',
    );

  const binding = classicCaptionBinding(project, edit.compositionId, edit.sourceTrackId, clip);
  if (edit.compositionId !== timeline.rootCompositionId || !binding)
    throw new RangeError('Classic CC edit does not match its saved caption placement.');
  const { projectComposition, visualTrackId, document, boundItem } = binding;

  const nextRange =
    'newStartUs' in edit
      ? { startUs: edit.newStartUs }
      : { durationUs: edit.newEndUs - clip.startUs };
  // Legacy items can live on their V1 caption row. The generic Spike-track
  // projection will not update that verified item when the row IDs differ.
  const legacyTail = 'newEndUs' in edit && boundItem.trackId !== edit.sourceTrackId;
  return {
    ...project,
    ...(legacyTail
      ? {
          universalTimeline: {
            ...document,
            items: document.items.map((item) =>
              item === boundItem ? { ...item, ...nextRange } : item,
            ),
          },
        }
      : {}),
    compositions: {
      ...project.compositions,
      [projectComposition.id]: {
        ...projectComposition,
        tracks: projectComposition.tracks.map((candidate) =>
          candidate.id !== visualTrackId
            ? candidate
            : {
                ...candidate,
                clips: candidate.clips.map((candidateClip) =>
                  candidateClip.id === clip.id ? { ...candidateClip, ...nextRange } : candidateClip,
                ),
              },
        ),
      },
    },
    updatedAt: new Date().toISOString(),
  };
}

/** Applies the same derived-document/universal-placement preparation as the human timeline bus. */
export function prepareTimelinePresentation(
  project: JoyProjectV1,
  audio: AudioState,
  beforeTimeline: SpikeProject,
  transaction: CommandTransaction,
): TimelinePresentationPreparation {
  let preparedProject = project;
  let preparedAudio = audio;
  let scratchTimeline = beforeTimeline;
  // Apply presentation preparation one command at a time so a transaction
  // containing more than one removal cannot orphan clip-owned state. The
  // timeline command transaction is still committed atomically by the caller.
  for (const command of transaction.commands) {
    let duplicatedTextObjectId: string | undefined;
    let duplicatedTextClipId: string | undefined;
    let pendingEditableTextDuplicate:
      | {
          readonly sourceClipId: string;
          readonly targetClipId: string;
          readonly isSplit?: boolean;
          readonly splitLocalUs?: number;
        }
      | undefined;
    const commandTransaction: CommandTransaction = {
      label: transaction.label,
      commands: [command],
    };
    switch (command.type) {
      case 'timeline.setClipAsset': {
        const document = preparedProject.universalTimeline;
        const { compositionId, trackId, clipId, assetId, curveReplacement } = command.payload;
        if (curveReplacement !== undefined) {
          const before = curveReplacement.before;
          const bindings = readClipObjectMap(preparedProject);
          const controllerId = bindings[clipId];
          const controller =
            controllerId === undefined ? undefined : preparedProject.visualObjects[controllerId];
          const matches = document?.items.filter(
            (item) => item.id === clipId && item.compositionId === compositionId,
          );
          const item = matches?.[0];
          if (
            controllerId === undefined ||
            controller?.kind !== 'null' ||
            controller.assetId !== before.assetId ||
            Object.values(bindings).filter((id) => id === controllerId).length !== 1 ||
            preparedProject.compositions[compositionId]?.tracks.some((track) =>
              track.clips.some((clip) => clip.id === clipId),
            ) ||
            matches?.length !== 1 ||
            item?.trackId !== trackId ||
            item.source.kind !== 'asset' ||
            item.source.id !== before.assetId ||
            item.startUs !== before.startUs ||
            item.durationUs !== before.durationUs ||
            (item.sourceInUs ?? 0) !== before.sourceInUs
          )
            throw new CommandError(
              'COMMAND_VALIDATION_SOURCE_BOUNDARY',
              'The saved timeline placement does not match the speed curve source.',
            );
          preparedProject = {
            ...preparedProject,
            visualObjects: {
              ...preparedProject.visualObjects,
              [controllerId]: { ...controller, assetId },
            },
          };
        }
        if (!document) break;
        const items = document.items.map((item) =>
          item.id === clipId &&
          item.compositionId === compositionId &&
          item.trackId === trackId &&
          item.source.kind === 'asset'
            ? { ...item, source: { ...item.source, id: assetId } }
            : item,
        );
        preparedProject = { ...preparedProject, universalTimeline: { ...document, items } };
        break;
      }
      case 'timeline.splitClip': {
        const source = findClip(scratchTimeline, command.payload.clipId);
        const splitLocalUs =
          source === undefined ? undefined : command.payload.atUs - source.startUs;
        if (editableTextObjectIdForClip(preparedProject, command.payload.clipId) !== undefined) {
          pendingEditableTextDuplicate = {
            sourceClipId: command.payload.clipId,
            targetClipId: command.payload.newClipId,
            isSplit: true,
            ...(splitLocalUs === undefined ? {} : { splitLocalUs }),
          };
        } else {
          const presentation = buildDerivedClipPresentation(
            preparedProject,
            preparedAudio,
            command.payload.clipId,
            [command.payload.newClipId],
            splitLocalUs === undefined ? {} : { splitLocalUs },
          );
          preparedProject = presentation.project;
          preparedAudio = presentation.audio;
        }
        break;
      }
      case 'timeline.duplicateClip': {
        if (editableTextObjectIdForClip(preparedProject, command.payload.clipId) !== undefined) {
          pendingEditableTextDuplicate = {
            sourceClipId: command.payload.clipId,
            targetClipId: command.payload.newClipId,
          };
        } else {
          const presentation = buildDerivedClipPresentation(
            preparedProject,
            preparedAudio,
            command.payload.clipId,
            [command.payload.newClipId],
          );
          preparedProject = presentation.project;
          preparedAudio = presentation.audio;
        }
        break;
      }
      case 'timeline.freezeFrame': {
        const presentation = buildDerivedClipPresentation(
          preparedProject,
          preparedAudio,
          command.payload.clipId,
          [command.payload.freezeClipId, command.payload.rightClipId],
        );
        preparedProject = presentation.project;
        preparedAudio = presentation.audio;
        break;
      }
      case 'timeline.removeClip':
        preparedProject = removeTimelineClipPresentation(
          preparedProject,
          command.payload.compositionId,
          command.payload.clipId,
        );
        break;
      case 'timeline.trimClipStart':
        if (
          recordString(
            preparedProject.pluginData[CLASSIC_CAPTION_KIND_MAP_KEY],
            command.payload.clipId,
          ) === 'caption'
        ) {
          throw new CommandError(
            'COMMAND_VALIDATION_UNSUPPORTED',
            'Classic CC start trims require a source-preserving placement edit.',
          );
        }
        break;
      case 'timeline.trimClipEnd':
        preparedProject = updateClassicCaptionPlacement(preparedProject, scratchTimeline, {
          compositionId: command.payload.compositionId,
          sourceTrackId: command.payload.trackId,
          targetTrackId: command.payload.trackId,
          clipId: command.payload.clipId,
          newEndUs: command.payload.newEndUs,
        });
        break;
      case 'timeline.moveClip':
        preparedProject = updateClassicCaptionPlacement(preparedProject, scratchTimeline, {
          compositionId: command.payload.compositionId,
          sourceTrackId: command.payload.trackId,
          targetTrackId: command.payload.trackId,
          clipId: command.payload.clipId,
          newStartUs: command.payload.newStartUs,
        });
        break;
      case 'timeline.moveElement':
        preparedProject = updateClassicCaptionPlacement(
          preparedProject,
          scratchTimeline,
          command.payload,
        );
        break;
      case 'timeline.moveElements':
        for (const move of command.payload.moves) {
          preparedProject = updateClassicCaptionPlacement(preparedProject, scratchTimeline, move);
        }
        break;
      default:
        break;
    }
    // Keep source ranges and derived-clip lookup truthful for later commands
    // in the same transaction (for example move → split or split → split).
    const timelineBeforeCommand = scratchTimeline;
    if (
      pendingEditableTextDuplicate !== undefined &&
      findClip(timelineBeforeCommand, pendingEditableTextDuplicate.targetClipId) !== undefined
    ) {
      throw new CommandError(
        'COMMAND_VALIDATION_DUPLICATE_ID',
        `duplicateClip: new clip id "${pendingEditableTextDuplicate.targetClipId}" already exists`,
      );
    }
    scratchTimeline = applyTransaction(scratchTimeline, commandTransaction).project;
    if (
      command.type === 'timeline.moveClip' ||
      command.type === 'timeline.trimClipEnd' ||
      command.type === 'timeline.trimClipStart'
    ) {
      const { compositionId, clipId } = command.payload;
      const after = findClip(scratchTimeline, clipId);
      if (
        after?.kind === 'video' &&
        after.assetId.startsWith('joy.text:') &&
        trimSourceAuthority(preparedProject)(command.payload, after) === 'authored'
      ) {
        const composition = preparedProject.compositions[compositionId];
        const matches = composition?.tracks
          .flatMap((track) => track.clips)
          .filter((clip) => clip.id === clipId);
        const saved = matches?.[0];
        if (
          composition &&
          matches?.length === 1 &&
          saved?.kind === 'video' &&
          saved.assetId === after.assetId
        ) {
          const { startUs, durationUs, sourceInUs } = after;
          preparedProject = {
            ...preparedProject,
            compositions: {
              ...preparedProject.compositions,
              [compositionId]: {
                ...composition,
                tracks: composition.tracks.map((track) =>
                  track.clips.includes(saved)
                    ? {
                        ...track,
                        clips: track.clips.map((clip) =>
                          clip === saved ? { ...clip, startUs, durationUs, sourceInUs } : clip,
                        ),
                      }
                    : track,
                ),
              },
            },
          };
        }
      }
    }
    if (pendingEditableTextDuplicate !== undefined) {
      const { sourceClipId, targetClipId } = pendingEditableTextDuplicate;
      const sourceBefore = findClip(timelineBeforeCommand, sourceClipId);
      const targetBefore = findClip(timelineBeforeCommand, targetClipId);
      const sourceAfter = findClip(scratchTimeline, sourceClipId);
      const targetAfter = findClip(scratchTimeline, targetClipId);
      if (
        sourceBefore === undefined ||
        targetBefore !== undefined ||
        sourceAfter === undefined ||
        targetAfter === undefined
      ) {
        continue;
      }

      const presentation = buildDerivedClipPresentation(
        preparedProject,
        preparedAudio,
        sourceClipId,
        [targetClipId],
        pendingEditableTextDuplicate.splitLocalUs === undefined
          ? {}
          : { splitLocalUs: pendingEditableTextDuplicate.splitLocalUs },
      );
      const cloned = cloneEditableTextBinding(
        presentation.project,
        sourceClipId,
        targetClipId,
        pendingEditableTextDuplicate.isSplit === true
          ? 0
          : targetAfter.startUs - sourceBefore.startUs,
      );
      if (cloned.objectId === undefined) {
        throw new Error('Placed editable text duplicate could not be independently bound.');
      }
      preparedProject = cloned.project;
      preparedAudio = presentation.audio;
      duplicatedTextObjectId = cloned.objectId;
      duplicatedTextClipId = targetClipId;
    }
    preparedProject = updateUniversalTimelineForTransaction(
      preparedProject,
      commandTransaction,
      scratchTimeline,
    );
    if (duplicatedTextObjectId !== undefined && duplicatedTextClipId !== undefined) {
      preparedProject = updateDuplicatedTextPlacement(
        preparedProject,
        duplicatedTextClipId,
        duplicatedTextObjectId,
      );
    }
  }
  if (
    preparedProject !== project ||
    transaction.commands.some(
      (command) =>
        command.type === 'timeline.insertClip' ||
        command.type === 'timeline.splitClip' ||
        command.type === 'timeline.duplicateClip' ||
        command.type === 'timeline.freezeFrame' ||
        command.type === 'timeline.restoreCompound' ||
        command.type === 'timeline.restoreTrackClips',
    )
  ) {
    // Keep newly inserted root audio/video/overlay clips (e.g. rational freeze hold clips)
    // in the same compound snapshot so App's ensureClipAudio effect does not call
    // synchronizeVisualProject afterwards and invalidate #snapshotUndo matching on Undo.
    const kinds = readTimelineElementKindMap(preparedProject);
    const rootClipIds =
      scratchTimeline.compositions[scratchTimeline.rootCompositionId]?.tracks.flatMap((track) =>
        track.clips
          .filter((clip) => {
            const kind = timelineElementKindForClip(clip, kinds);
            return kind === 'video' || kind === 'overlay' || kind === 'audio';
          })
          .map((clip) => clip.id),
      ) ?? [];
    const syncedAudio = ensureClipAudio(preparedAudio, rootClipIds);
    if (syncedAudio !== preparedAudio) {
      preparedAudio = syncedAudio;
      preparedProject = withProjectAudio(preparedProject, preparedAudio);
    }
  }
  return { project: preparedProject, audio: preparedAudio };
}

export function audioStateFromProject(project: Pick<JoyProjectV1, 'audio'>): AudioState {
  const audio = project.audio;
  if (audio === undefined)
    return {
      clips: {},
      buses: [
        { id: 'master', name: 'Master', gain: 1, pan: 0, mute: false, solo: false, inputs: [] },
      ],
      effects: [],
    };
  return {
    clips: audio.clips,
    buses: audio.buses,
    effects: audio.effects.map((effect) => ({
      id: effect.id,
      targetId: effect.targetId,
      effect: effect.effect as unknown as AudioState['effects'][number]['effect'],
    })),
  };
}
