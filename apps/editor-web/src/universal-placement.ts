import {
  CommandError,
  projectSlipClip,
  syncSceneClipsForTransaction,
  type CommandTransaction,
} from '@joy-media/commands';
import type {
  Clip,
  JoyProjectV1,
  SpikeProject,
  TrackV1,
  TimelineElementKind,
  UniversalTimelineItem,
  UniversalTimelineSource,
} from '@joy-media/project-schema';
import {
  normalizeUniversalTimeline,
  projectUniversalRetime,
  UNIVERSAL_TIMELINE_SCHEMA_VERSION,
} from '@joy-media/project-schema';

export interface UniversalPlacementBinding {
  readonly id: string;
  readonly compositionId: string;
  readonly trackId: string;
  readonly elementKind: TimelineElementKind;
  readonly startUs: number;
  readonly durationUs: number;
  readonly source: UniversalTimelineSource;
  readonly sourceInUs?: number;
  readonly withinTrackOrder?: number;
}

/**
 * Copy-on-write update for the universal Timeline document. Legacy bindings are
 * projected first, so adding the first new element does not discard old clips.
 */
export function upsertUniversalTimelineBinding(
  project: JoyProjectV1,
  binding: UniversalPlacementBinding,
): JoyProjectV1 {
  const normalized = normalizeUniversalTimeline(project);
  const withoutBinding = normalized.document.items.filter((item) => item.id !== binding.id);
  const trackItems = withoutBinding.filter(
    (item) => item.compositionId === binding.compositionId && item.trackId === binding.trackId,
  );
  const nextOrder =
    binding.withinTrackOrder ??
    trackItems.reduce((highest, item) => Math.max(highest, item.withinTrackOrder), -1) + 1;
  const item: UniversalTimelineItem = {
    id: binding.id,
    compositionId: binding.compositionId,
    trackId: binding.trackId,
    elementKind: binding.elementKind,
    startUs: binding.startUs,
    durationUs: binding.durationUs,
    source: binding.source,
    withinTrackOrder: nextOrder,
    ...(binding.sourceInUs === undefined ? {} : { sourceInUs: binding.sourceInUs }),
  };
  return {
    ...project,
    universalTimeline: {
      schemaVersion: UNIVERSAL_TIMELINE_SCHEMA_VERSION,
      items: [...withoutBinding, item],
    },
    updatedAt: new Date().toISOString(),
  };
}

export function removeUniversalTimelineBinding(
  project: JoyProjectV1,
  itemId: string,
): JoyProjectV1 {
  const normalized = normalizeUniversalTimeline(project);
  const items = normalized.document.items.filter((item) => item.id !== itemId);
  if (items.length === normalized.document.items.length) return project;
  return {
    ...project,
    universalTimeline: { schemaVersion: UNIVERSAL_TIMELINE_SCHEMA_VERSION, items },
    updatedAt: new Date().toISOString(),
  };
}

/** Keeps copy-on-write bindings aligned with ordinary Timeline commands. */
export function updateUniversalTimelineForTransaction(
  project: JoyProjectV1,
  transaction: CommandTransaction,
  timeline?: SpikeProject,
): JoyProjectV1 {
  const first = transaction.commands[0];
  if (transaction.commands.length === 1 && first?.type === 'timeline.retimeClip')
    return applyUniversalRetime(project, first.payload);
  if (transaction.commands.length === 1 && first?.type === 'timeline.slipClip')
    return applySlipPlacement(project, first.payload);
  const normalized = normalizeUniversalTimeline(project);
  let items = [...normalized.document.items];
  let changed = false;
  const protectedClipIds = new Set<string>();
  for (const command of transaction.commands) {
    switch (command.type) {
      case 'timeline.retimeClip': {
        protectedClipIds.add(command.payload.clipId);
        const previous = changed
          ? { ...project, universalTimeline: { ...normalized.document, items } }
          : project;
        const next = applyUniversalRetime(previous, command.payload);
        if (next !== previous) {
          items = [...next.universalTimeline!.items];
          changed = true;
        }
        break;
      }
      case 'timeline.slipClip': {
        protectedClipIds.add(command.payload.clipId);
        const previous = changed
          ? { ...project, universalTimeline: { ...normalized.document, items } }
          : project;
        const projected = applySlipPlacement(previous, command.payload);
        if (projected.universalTimeline !== previous.universalTimeline) {
          items = [...projected.universalTimeline!.items];
          changed = true;
        }
        project = projected;
        break;
      }
      case 'timeline.trimClipStart': {
        items = items.map((item) => {
          if (
            (item.id !== command.payload.clipId &&
              !item.id.startsWith(`${command.payload.clipId}:object:`)) ||
            item.compositionId !== command.payload.compositionId ||
            item.trackId !== command.payload.trackId
          )
            return item;
          const deltaUs = command.payload.newStartUs - item.startUs;
          return {
            ...item,
            startUs: command.payload.newStartUs,
            durationUs: item.durationUs - deltaUs,
            ...(item.sourceInUs === undefined
              ? {}
              : {
                  sourceInUs: sourceInAfterStartTrim(
                    project,
                    timeline,
                    command.payload.clipId,
                    item,
                    deltaUs,
                  ),
                }),
          };
        });
        changed = true;
        break;
      }
      case 'timeline.trimClipEnd': {
        items = items.map((item) =>
          (item.id === command.payload.clipId ||
            item.id.startsWith(`${command.payload.clipId}:object:`)) &&
          item.compositionId === command.payload.compositionId &&
          item.trackId === command.payload.trackId
            ? {
                ...item,
                durationUs: command.payload.newEndUs - item.startUs,
              }
            : item,
        );
        changed = true;
        break;
      }
      case 'timeline.moveElement': {
        const movingIds = items
          .filter(
            (item) =>
              item.id === command.payload.clipId ||
              item.id.startsWith(`${command.payload.clipId}:object:`),
          )
          .map((item) => item.id);
        const moving = items.find(
          (item) =>
            item.id === command.payload.clipId ||
            item.id.startsWith(`${command.payload.clipId}:object:`),
        );
        const targetItems = items.filter(
          (item) =>
            item.compositionId === command.payload.compositionId &&
            item.trackId === command.payload.targetTrackId &&
            item.id !== command.payload.clipId &&
            !item.id.startsWith(`${command.payload.clipId}:object:`),
        );
        const targetOrder =
          moving === undefined
            ? 0
            : targetItems.reduce((highest, item) => Math.max(highest, item.withinTrackOrder), -1) +
              1;
        items = items.map((item) =>
          item.id === command.payload.clipId ||
          item.id.startsWith(`${command.payload.clipId}:object:`)
            ? {
                ...item,
                trackId: command.payload.targetTrackId,
                startUs: command.payload.newStartUs,
                ...(moving?.trackId === command.payload.targetTrackId
                  ? {}
                  : {
                      withinTrackOrder: targetOrder + Math.max(0, movingIds.indexOf(item.id)),
                    }),
              }
            : item,
        );
        changed = true;
        break;
      }
      case 'timeline.moveElements': {
        const movingClipIds = new Set(command.payload.moves.map((move) => move.clipId));
        for (const move of command.payload.moves) {
          const movingIds = items
            .filter(
              (item) => item.id === move.clipId || item.id.startsWith(`${move.clipId}:object:`),
            )
            .map((item) => item.id);
          const targetOrder =
            items
              .filter(
                (item) =>
                  item.compositionId === move.compositionId &&
                  item.trackId === move.targetTrackId &&
                  !movingClipIds.has(item.id) &&
                  ![...movingClipIds].some((id) => item.id.startsWith(`${id}:object:`)),
              )
              .reduce((highest, item) => Math.max(highest, item.withinTrackOrder), -1) + 1;
          items = items.map((item) =>
            item.id === move.clipId || item.id.startsWith(`${move.clipId}:object:`)
              ? {
                  ...item,
                  trackId: move.targetTrackId,
                  startUs: move.newStartUs,
                  ...(move.sourceTrackId === move.targetTrackId
                    ? {}
                    : {
                        withinTrackOrder: targetOrder + Math.max(0, movingIds.indexOf(item.id)),
                      }),
                }
              : item,
          );
        }
        changed = true;
        break;
      }
      case 'timeline.moveClip': {
        items = items.map((item) =>
          item.id === command.payload.clipId ||
          item.id.startsWith(`${command.payload.clipId}:object:`)
            ? { ...item, startUs: command.payload.newStartUs }
            : item,
        );
        changed = true;
        break;
      }
      case 'timeline.removeClip': {
        const next = items.filter(
          (item) =>
            item.id !== command.payload.clipId &&
            !item.id.startsWith(`${command.payload.clipId}:object:`),
        );
        changed ||= next.length !== items.length;
        items = next;
        break;
      }
      case 'timeline.insertClip': {
        if (items.some((item) => item.id === command.payload.clip.id)) break;
        const trackItems = items.filter(
          (item) =>
            item.compositionId === command.payload.compositionId &&
            item.trackId === command.payload.trackId,
        );
        const targetTrack = timeline?.compositions[command.payload.compositionId]?.tracks.find(
          (track) => track.id === command.payload.trackId,
        );
        items.push({
          id: command.payload.clip.id,
          compositionId: command.payload.compositionId,
          trackId: command.payload.trackId,
          elementKind: targetTrack?.family === 'audio' ? 'audio' : 'video',
          startUs: command.payload.clip.startUs,
          durationUs: command.payload.clip.durationUs,
          source:
            command.payload.clip.kind === 'video'
              ? { kind: 'asset', id: command.payload.clip.assetId }
              : { kind: 'composition', id: command.payload.clip.compositionId },
          ...(command.payload.clip.kind === 'video'
            ? { sourceInUs: command.payload.clip.sourceInUs }
            : {}),
          withinTrackOrder:
            trackItems.reduce((highest, item) => Math.max(highest, item.withinTrackOrder), -1) + 1,
        });
        changed = true;
        break;
      }
      case 'timeline.splitClip': {
        const source = items.find((item) => item.id === command.payload.clipId);
        if (source === undefined) break;
        const sourceClip = findTimelineClip(timeline, command.payload, command.payload.clipId);
        const derivedClip = findTimelineClip(timeline, command.payload, command.payload.newClipId);
        if (sourceClip !== undefined && derivedClip !== undefined) {
          items = cloneDerivedUniversalItems(
            items,
            command.payload.clipId,
            [sourceClip, derivedClip],
            [command.payload.clipId, command.payload.newClipId],
          );
        } else {
          const leftDuration = command.payload.atUs - source.startUs;
          const rightDuration = source.durationUs - leftDuration;
          if (leftDuration <= 0 || rightDuration <= 0) break;
          items = items.map((item) =>
            item.id === source.id ? { ...item, durationUs: leftDuration } : item,
          );
          items.push({
            ...source,
            id: command.payload.newClipId,
            startUs: command.payload.atUs,
            durationUs: rightDuration,
          });
        }
        changed = true;
        break;
      }
      case 'timeline.duplicateClip': {
        const source = items.find((item) => item.id === command.payload.clipId);
        if (source === undefined || items.some((item) => item.id === command.payload.newClipId))
          break;
        const sourceClip = findTimelineClip(timeline, command.payload, command.payload.clipId);
        const derivedClip = findTimelineClip(timeline, command.payload, command.payload.newClipId);
        if (sourceClip !== undefined && derivedClip !== undefined)
          items = cloneDerivedUniversalItems(
            items,
            command.payload.clipId,
            [sourceClip, derivedClip],
            [command.payload.clipId, command.payload.newClipId],
          );
        else
          items.push({
            ...source,
            id: command.payload.newClipId,
            startUs: command.payload.newStartUs ?? source.startUs + source.durationUs,
          });
        changed = true;
        break;
      }
      case 'timeline.freezeFrame': {
        const source = items.find((item) => item.id === command.payload.clipId);
        if (source === undefined) break;
        const sourceClip = findTimelineClip(timeline, command.payload, command.payload.clipId);
        const freezeClip = findTimelineClip(
          timeline,
          command.payload,
          command.payload.freezeClipId,
        );
        const rightClip = findTimelineClip(timeline, command.payload, command.payload.rightClipId);
        if (sourceClip !== undefined && freezeClip !== undefined && rightClip !== undefined)
          items = cloneDerivedUniversalItems(
            items,
            command.payload.clipId,
            [sourceClip, freezeClip, rightClip],
            [command.payload.clipId, command.payload.freezeClipId, command.payload.rightClipId],
          );
        else {
          const leftDuration = command.payload.atUs - source.startUs;
          const rightDuration = source.durationUs - leftDuration;
          if (leftDuration <= 0 || rightDuration <= 0 || command.payload.holdUs <= 0) break;
          items = items.map((item) =>
            item.id === source.id ? { ...item, durationUs: leftDuration } : item,
          );
          items.push(
            { ...source, id: command.payload.freezeClipId, durationUs: command.payload.holdUs },
            { ...source, id: command.payload.rightClipId, durationUs: rightDuration },
          );
        }
        changed = true;
        break;
      }
      case 'timeline.addTrack': {
        const composition = project.compositions[command.payload.compositionId];
        if (
          composition === undefined ||
          composition.tracks.some((track) => track.id === command.payload.track.id)
        )
          break;
        const track = adaptSpikeTrack(command.payload.track);
        project = {
          ...project,
          compositions: {
            ...project.compositions,
            [command.payload.compositionId]: {
              ...composition,
              tracks: [...composition.tracks, track],
            },
          },
        };
        for (const clip of track.clips) {
          if (items.some((item) => item.id === clip.id)) continue;
          const trackItems = items.filter(
            (item) =>
              item.compositionId === command.payload.compositionId && item.trackId === track.id,
          );
          items.push({
            id: clip.id,
            compositionId: command.payload.compositionId,
            trackId: track.id,
            elementKind:
              clip.kind === 'caption'
                ? 'caption'
                : clip.kind === 'composition'
                  ? 'composition'
                  : 'video',
            startUs: clip.startUs,
            durationUs: clip.durationUs,
            source:
              clip.kind === 'video'
                ? { kind: 'asset', id: clip.assetId }
                : clip.kind === 'composition'
                  ? { kind: 'composition', id: clip.compositionId }
                  : { kind: 'caption', id: clip.captionDocumentId },
            ...(clip.kind === 'video' ? { sourceInUs: clip.sourceInUs } : {}),
            withinTrackOrder:
              trackItems.reduce((highest, item) => Math.max(highest, item.withinTrackOrder), -1) +
              1,
          });
        }
        changed = true;
        break;
      }
      case 'timeline.removeTrack': {
        const composition = project.compositions[command.payload.compositionId];
        if (
          composition === undefined ||
          !composition.tracks.some((track) => track.id === command.payload.trackId)
        )
          break;
        project = {
          ...project,
          compositions: {
            ...project.compositions,
            [command.payload.compositionId]: {
              ...composition,
              tracks: composition.tracks.filter((track) => track.id !== command.payload.trackId),
            },
          },
        };
        const next = items.filter(
          (item) =>
            item.compositionId !== command.payload.compositionId ||
            item.trackId !== command.payload.trackId,
        );
        changed ||= next.length !== items.length;
        items = next;
        changed = true;
        break;
      }
      case 'timeline.reorderTrack': {
        const composition = project.compositions[command.payload.compositionId];
        if (composition === undefined) break;
        project = {
          ...project,
          compositions: {
            ...project.compositions,
            [command.payload.compositionId]: {
              ...composition,
              tracks: composition.tracks.map((track) =>
                track.id === command.payload.trackId
                  ? { ...track, order: command.payload.newOrder }
                  : track,
              ),
            },
          },
        };
        changed = true;
        break;
      }
      case 'timeline.reorderTracks': {
        const composition = project.compositions[command.payload.compositionId];
        if (composition === undefined) break;
        const orders = new Map(
          command.payload.orders.map((entry) => [entry.trackId, entry.newOrder]),
        );
        project = {
          ...project,
          compositions: {
            ...project.compositions,
            [command.payload.compositionId]: {
              ...composition,
              tracks: composition.tracks.map((track) => {
                const order = orders.get(track.id);
                return order === undefined ? track : { ...track, order };
              }),
            },
          },
        };
        changed = true;
        break;
      }
      case 'timeline.renameTrack': {
        const composition = project.compositions[command.payload.compositionId];
        if (composition === undefined) break;
        project = {
          ...project,
          compositions: {
            ...project.compositions,
            [command.payload.compositionId]: {
              ...composition,
              tracks: composition.tracks.map((track) => {
                if (track.id !== command.payload.trackId) return track;
                if (command.payload.newName === undefined) {
                  const withoutName = { ...track };
                  Reflect.deleteProperty(withoutName, 'name');
                  return withoutName;
                }
                return { ...track, name: command.payload.newName };
              }),
            },
          },
        };
        changed = true;
        break;
      }
      case 'property.setTrackEnabled': {
        const { compositionId, trackId, enabled } = command.payload;
        const composition = project.compositions[compositionId];
        const creativeTrack = composition?.tracks.find((track) => track.id === trackId);
        const deckTrack = project.timelineTrackDeck?.rows.find(
          (row) => row.compositionId === compositionId && row.trackId === trackId,
        );
        if (
          composition !== undefined &&
          creativeTrack !== undefined &&
          creativeTrack.enabled !== enabled
        ) {
          project = {
            ...project,
            compositions: {
              ...project.compositions,
              [compositionId]: {
                ...composition,
                tracks: composition.tracks.map((track) =>
                  track === creativeTrack ? { ...track, enabled } : track,
                ),
              },
            },
          };
          changed = true;
        }
        if (deckTrack !== undefined && deckTrack.enabled !== enabled) changed = true;
        break;
      }
      case 'timeline.setTrackFamily':
      case 'timeline.setTrackLocked':
      case 'timeline.setTrackSolo': {
        const composition = project.compositions[command.payload.compositionId];
        if (composition === undefined) break;
        project = {
          ...project,
          compositions: {
            ...project.compositions,
            [command.payload.compositionId]: {
              ...composition,
              tracks: composition.tracks.map((track) => {
                if (track.id !== command.payload.trackId) return track;
                if (command.type === 'timeline.setTrackFamily') {
                  const next = { ...track };
                  if (command.payload.family === undefined) Reflect.deleteProperty(next, 'family');
                  else next.family = command.payload.family;
                  return next;
                }
                if (command.type === 'timeline.setTrackLocked')
                  return { ...track, locked: command.payload.locked ?? false };
                return { ...track, solo: command.payload.solo };
              }),
            },
          },
        };
        changed = true;
        break;
      }
      case 'timeline.setTrackLabelColor': {
        // Label color belongs to the editor deck. Keep creative tracks byte
        // stable; a deck-aware caller mirrors this metadata separately.
        changed = true;
        break;
      }
      default:
        break;
    }
  }
  if (!changed) {
    return syncVisualCompositionClipsFromTimeline(
      syncSceneClipsForTransaction(project, transaction, timeline),
      timeline,
      protectedClipIds,
    );
  }
  items = reindexUniversalItems(items);
  const deckProject = syncTrackDeckMetadata(project, transaction, timeline);
  return syncVisualCompositionClipsFromTimeline(
    syncSceneClipsForTransaction(
      {
        ...deckProject,
        universalTimeline: { schemaVersion: UNIVERSAL_TIMELINE_SCHEMA_VERSION, items },
        updatedAt: new Date().toISOString(),
      },
      transaction,
      timeline,
    ),
    timeline,
    protectedClipIds,
  );
}

/**
 * Keeps `visual.compositions` clip timings, cross-track moves, splits, and deletions aligned
 * with `timeline` (`SpikeProject`) so legacy readers never observe stale `5s` clip mirrors
 * after UI timeline trims/splits/removals (`BUG-QA-04c`), while strictly preserving caption
 * clips, clips already projected by slip/retime commands in the same transaction, and
 * `project.assets` referential integrity.
 */
function syncVisualCompositionClipsFromTimeline(
  project: JoyProjectV1,
  timeline: SpikeProject | undefined,
  protectedClipIds: ReadonlySet<string> = new Set(),
): JoyProjectV1 {
  if (timeline === undefined) return project;
  let anyCompChanged = false;
  const nextCompositions: Record<string, JoyProjectV1['compositions'][string]> = {};

  for (const [compId, visualComp] of Object.entries(project.compositions)) {
    const timelineComp = timeline.compositions[compId];
    if (timelineComp === undefined) {
      nextCompositions[compId] = visualComp;
      continue;
    }

    const existingMirroredClips = new Map<string, TrackV1['clips'][number]>();
    for (const vt of visualComp.tracks) {
      for (const vc of vt.clips) {
        if (vc.kind !== 'caption') existingMirroredClips.set(vc.id, vc);
      }
    }

    let compTracksChanged = false;
    const nextTracks: TrackV1[] = visualComp.tracks.map((visualTrack) => {
      const timelineTrack = timelineComp.tracks.find((t) => t.id === visualTrack.id);
      if (timelineTrack === undefined) {
        return visualTrack;
      }
      const captionClips = visualTrack.clips.filter((c) => c.kind === 'caption');
      const syncedClips: Array<TrackV1['clips'][number]> = [...captionClips];
      for (const tlClip of timelineTrack.clips) {
        const prior = existingMirroredClips.get(tlClip.id);
        if (protectedClipIds.has(tlClip.id) && prior !== undefined) {
          syncedClips.push(prior);
          continue;
        }
        if (tlClip.kind === 'video') {
          const validAsset =
            Object.hasOwn(project.assets, tlClip.assetId) || prior?.kind === 'video';
          if (!validAsset) continue;
          const assetId = Object.hasOwn(project.assets, tlClip.assetId)
            ? tlClip.assetId
            : (prior as Extract<TrackV1['clips'][number], { kind: 'video' }>).assetId;
          syncedClips.push({
            ...(prior?.kind === 'video' ? prior : {}),
            id: tlClip.id,
            kind: 'video',
            assetId,
            startUs: tlClip.startUs,
            durationUs: tlClip.durationUs,
            sourceInUs: tlClip.sourceInUs,
            ...(tlClip.playbackRate === undefined ? {} : { playbackRate: tlClip.playbackRate }),
            ...(tlClip.reversed === undefined ? {} : { reversed: tlClip.reversed }),
          });
        } else if (tlClip.kind === 'composition') {
          if (!Object.hasOwn(project.compositions, tlClip.compositionId) && prior === undefined) {
            continue;
          }
          syncedClips.push({
            ...(prior?.kind === 'composition' ? prior : {}),
            id: tlClip.id,
            kind: 'composition',
            compositionId: tlClip.compositionId,
            startUs: tlClip.startUs,
            durationUs: tlClip.durationUs,
            childOffsetUs: tlClip.childOffsetUs,
          });
        }
      }

      const unchanged =
        syncedClips.length === visualTrack.clips.length &&
        syncedClips.every((clip, idx) => {
          const old = visualTrack.clips[idx];
          return (
            old !== undefined &&
            old.id === clip.id &&
            old.kind === clip.kind &&
            old.startUs === clip.startUs &&
            old.durationUs === clip.durationUs &&
            (clip.kind !== 'video' ||
              (old.kind === 'video' &&
                old.assetId === clip.assetId &&
                old.sourceInUs === clip.sourceInUs &&
                old.playbackRate === clip.playbackRate &&
                old.reversed === clip.reversed))
          );
        });
      if (unchanged) return visualTrack;
      compTracksChanged = true;
      return {
        ...visualTrack,
        clips: syncedClips,
      };
    });

    if (compTracksChanged) {
      anyCompChanged = true;
      nextCompositions[compId] = {
        ...visualComp,
        tracks: nextTracks,
      };
    } else {
      nextCompositions[compId] = visualComp;
    }
  }

  return anyCompChanged ? { ...project, compositions: nextCompositions } : project;
}

function applyUniversalRetime(
  project: JoyProjectV1,
  payload: Parameters<typeof projectUniversalRetime>[1],
): JoyProjectV1 {
  const projected = projectUniversalRetime(project, payload);
  if (!projected)
    throw new CommandError(
      'COMMAND_VALIDATION_UNSUPPORTED',
      'The saved timeline placement does not match the clip being retimed.',
    );
  return projected;
}

function applySlipPlacement(
  project: JoyProjectV1,
  payload: Parameters<typeof projectSlipClip>[1],
): JoyProjectV1 {
  const projected = projectSlipClip(project, payload);
  if (!projected)
    throw new CommandError(
      'COMMAND_VALIDATION_UNSUPPORTED',
      'The saved timeline source does not match the clip being slipped.',
    );
  return projected;
}

function sourceInAfterStartTrim(
  project: JoyProjectV1,
  timeline: SpikeProject | undefined,
  clipId: string,
  item: UniversalTimelineItem,
  deltaUs: number,
): number {
  // The timeline is the authority for rate and direction; the visual project is only the fallback.
  const clip =
    findTimelineClip(timeline, item, clipId) ??
    project.compositions[item.compositionId]?.tracks
      .find((track) => track.id === item.trackId)
      ?.clips.find((candidate) => candidate.id === clipId);
  if (clip?.kind === 'video') {
    const direction = clip.reversed === true ? -1 : 1;
    return item.sourceInUs! + Math.round(deltaUs * (clip.playbackRate ?? 1)) * direction;
  }
  return item.sourceInUs! + deltaUs;
}

function findTimelineClip(
  timeline: SpikeProject | undefined,
  target: { readonly compositionId: string; readonly trackId: string },
  clipId: string,
): Clip | undefined {
  return timeline?.compositions[target.compositionId]?.tracks
    .find((track) => track.id === target.trackId)
    ?.clips.find((clip) => clip.id === clipId);
}

function cloneDerivedUniversalItems(
  items: UniversalTimelineItem[],
  originalClipId: string,
  clips: readonly Clip[],
  clipIds: readonly string[],
): UniversalTimelineItem[] {
  const sourceItems = items.filter(
    (item) => item.id === originalClipId || item.id.startsWith(`${originalClipId}:object:`),
  );
  if (sourceItems.length === 0) return items;
  const withoutDerived = items.filter(
    (item) =>
      !clipIds
        .slice(1)
        .some((clipId) => item.id === clipId || item.id.startsWith(`${clipId}:object:`)),
  );
  const next = withoutDerived.map((item) => {
    const isSource = item.id === originalClipId || item.id.startsWith(`${originalClipId}:object:`);
    return isSource ? updateUniversalItemForClip(item, clips[0]!) : item;
  });
  for (let index = 1; index < clips.length; index += 1) {
    const clip = clips[index]!;
    for (const sourceItem of sourceItems) {
      const suffix = sourceItem.id.slice(originalClipId.length);
      next.push(updateUniversalItemForClip({ ...sourceItem, id: clipIds[index]! + suffix }, clip));
    }
  }
  return next;
}

function updateUniversalItemForClip(
  item: UniversalTimelineItem,
  clip: Clip,
): UniversalTimelineItem {
  return {
    ...item,
    startUs: clip.startUs,
    durationUs: clip.durationUs,
    ...(item.id === clip.id && clip.kind === 'video' ? { sourceInUs: clip.sourceInUs } : {}),
  };
}

function reindexUniversalItems(items: readonly UniversalTimelineItem[]): UniversalTimelineItem[] {
  const orders = new Map<string, number>();
  return items.map((item) => {
    const key = `${item.compositionId}:${item.trackId}`;
    const withinTrackOrder = orders.get(key) ?? 0;
    orders.set(key, withinTrackOrder + 1);
    return { ...item, withinTrackOrder };
  });
}

function adaptSpikeTrack(track: {
  readonly id: string;
  readonly family?: 'visual' | 'audio';
  readonly name?: string;
  readonly order: number;
  readonly enabled: boolean;
  readonly locked?: boolean;
  readonly clips: readonly Clip[];
}): TrackV1 {
  return {
    id: track.id,
    kind: track.family === 'audio' ? 'audio' : 'video',
    ...(track.family === undefined ? {} : { family: track.family }),
    name: track.name ?? track.id,
    order: track.order,
    enabled: track.enabled,
    locked: track.locked === true,
    clips: track.clips.map((clip) => (clip.kind === 'composition' ? { ...clip } : { ...clip })),
  };
}

function syncTrackDeckMetadata(
  project: JoyProjectV1,
  transaction: CommandTransaction,
  timeline?: SpikeProject,
): JoyProjectV1 {
  const rows = [...(project.timelineTrackDeck?.rows ?? [])];
  const rowIndex = (compositionId: string, trackId: string) =>
    rows.findIndex((row) => row.compositionId === compositionId && row.trackId === trackId);
  const upsert = (
    compositionId: string,
    trackId: string,
    patch: Partial<(typeof rows)[number]>,
  ) => {
    const index = rowIndex(compositionId, trackId);
    const creative = project.compositions[compositionId]?.tracks.find(
      (track) => track.id === trackId,
    );
    const classic = timeline?.compositions[compositionId]?.tracks.find(
      (track) => track.id === trackId,
    );
    const base =
      index >= 0
        ? rows[index]!
        : {
            compositionId,
            trackId,
            family:
              creative?.family ??
              (creative?.kind === 'audio' ? 'audio' : undefined) ??
              classic?.family ??
              'visual',
            name: creative?.name ?? classic?.name ?? trackId,
            order: creative?.order ?? classic?.order ?? 0,
            enabled: classic?.enabled ?? creative?.enabled ?? true,
            locked: creative?.locked ?? classic?.locked ?? false,
            ...(classic?.labelColor === undefined ? {} : { labelColor: classic.labelColor }),
          };
    const next = { ...base, ...patch };
    if (index >= 0) rows[index] = next;
    else rows.push(next);
  };
  for (const command of transaction.commands) {
    if (command.type === 'timeline.setTrackLabelColor') {
      upsert(
        command.payload.compositionId,
        command.payload.trackId,
        command.payload.labelColor === undefined ? {} : { labelColor: command.payload.labelColor },
      );
      // No colour in the command means "back to the default": the row must lose its colour (Undo of the first
      // colour, and the Default choice, left the old colour in the deck before).
      if (command.payload.labelColor === undefined) {
        const index = rowIndex(command.payload.compositionId, command.payload.trackId);
        if (index >= 0) {
          const { labelColor: _removed, ...rest } = rows[index]!;
          rows[index] = rest;
        }
      }
    } else if (command.type === 'property.setTrackEnabled')
      upsert(command.payload.compositionId, command.payload.trackId, {
        enabled: command.payload.enabled,
      });
    else if (command.type === 'timeline.setTrackLocked')
      upsert(command.payload.compositionId, command.payload.trackId, {
        locked: command.payload.locked ?? false,
      });
    else if (command.type === 'timeline.setTrackSolo')
      upsert(command.payload.compositionId, command.payload.trackId, {
        solo: command.payload.solo,
      });
    else if (command.type === 'timeline.setTrackFamily' && command.payload.family !== undefined)
      upsert(command.payload.compositionId, command.payload.trackId, {
        family: command.payload.family,
      });
    else if (command.type === 'timeline.renameTrack' && command.payload.newName !== undefined)
      upsert(command.payload.compositionId, command.payload.trackId, {
        name: command.payload.newName,
      });
    else if (command.type === 'timeline.reorderTracks')
      for (const entry of command.payload.orders)
        upsert(command.payload.compositionId, entry.trackId, { order: entry.newOrder });
    else if (command.type === 'timeline.addTrack') {
      const track = command.payload.track;
      upsert(command.payload.compositionId, track.id, {
        family: track.family === 'audio' ? 'audio' : 'visual',
        ...(track.name === undefined ? {} : { name: track.name }),
        order: track.order,
        enabled: track.enabled,
        locked: track.locked === true,
        ...(track.labelColor === undefined ? {} : { labelColor: track.labelColor }),
      });
    } else if (command.type === 'timeline.removeTrack') {
      const index = rowIndex(command.payload.compositionId, command.payload.trackId);
      if (index >= 0) rows.splice(index, 1);
    }
  }
  return { ...project, timelineTrackDeck: { schemaVersion: 1, rows } };
}
