import { createHash } from 'node:crypto';
import {
  readSavedProjectHead,
  readSavedProjectHeadFromDatabase,
  withProjectFolderOperation,
  type ProjectHead,
} from '@joy-media/project-persistence/desktop';
import { folderProfile, openSelectedFolder } from '../utils/project-folder-route.js';
import { normalizeUniversalTimeline } from '@joy-media/project-schema';
import type { CliFlags } from '../cli.js';
import { logLine } from '../utils/logger.js';
import { decodeCursor, encodeCursor } from '../utils/saved-query-cursor.js';
import {
  CommandFailure,
  emitJson,
  getDefaultSqlitePath,
  reportFailure,
  usageFailure,
} from '../utils/project-loader.js';

const ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/u;
const MAX_LIMIT = 200;
const DEFAULT_LIMIT = 50;

function toMicroseconds(seconds: number | undefined): number | undefined {
  if (seconds === undefined) return undefined;
  const us = Math.round(seconds * 1_000_000);
  if (!Number.isSafeInteger(us)) throw usageFailure('The query time is out of range.');
  return us;
}

/** Re-open the saved project head and query its canonical timeline projection, without provisioning storage. */
export function handleSavedTimelineQuery(
  kind: 'timeline' | 'track',
  args: readonly string[],
  flags: CliFlags,
  providedHead?: ProjectHead,
): number {
  try {
    const projectId = flags.project;
    const limit = flags.limit ?? DEFAULT_LIMIT;
    const startUs = toMicroseconds(flags.start);
    const endUs = toMicroseconds(flags.end);
    if (
      args.length > 0 ||
      projectId === undefined ||
      !ID.test(projectId) ||
      flags.apply ||
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      limit > MAX_LIMIT ||
      (startUs !== undefined && endUs !== undefined && startUs >= endUs) ||
      (kind === 'track' &&
        (flags.track !== undefined ||
          flags.clip !== undefined ||
          startUs !== undefined ||
          endUs !== undefined))
    ) {
      throw usageFailure(
        kind === 'track'
          ? 'Use track list --project <catalog-id> [--composition <id>] [--limit <1-200>] [--cursor <token>].'
          : 'Use timeline query --project <catalog-id> [--track <id>] [--clip <id>] [--start <seconds>] [--end <seconds>].',
      );
    }
    const filter = createHash('sha256')
      .update(
        JSON.stringify([
          kind,
          projectId,
          flags.composition ?? null,
          flags.track ?? null,
          flags.clip ?? null,
          startUs,
          endUs,
        ]),
      )
      .digest('hex');
    const cursor = decodeCursor(flags.cursor, filter);
    const path = flags.sqlitePath ?? getDefaultSqlitePath({ provision: false });
    let head;
    try {
      head = providedHead ?? readSavedProjectHead(path, projectId);
    } catch {
      throw new CommandFailure('PROJECT_HEAD_UNREADABLE', 'The saved project could not be read.');
    }
    if (head === undefined)
      throw new CommandFailure('PROJECT_HEAD_NOT_FOUND', 'The saved project was not found.');
    if (
      [cursor?.revision, flags.expectedRevision].some(
        (revision) => revision !== undefined && revision !== head.revision,
      )
    ) {
      if (flags.json)
        emitJson({
          type: 'error',
          code: 'PROJECT_HEAD_STALE',
          currentRevision: head.revision,
          message: 'The query revision changed. Run the query from the first page.',
        });
      else logLine('The query revision changed. Run the query from the first page.');
      return 1;
    }

    const { timeline, visual } = head.bundle;
    const compositionId = flags.composition ?? visual.rootCompositionId;
    if (!Object.hasOwn(visual.compositions, compositionId))
      throw new CommandFailure('COMPOSITION_NOT_FOUND', 'No saved composition has that ID.');
    const composition = visual.compositions[compositionId]!;
    const spike = Object.hasOwn(timeline.compositions, compositionId)
      ? timeline.compositions[compositionId]
      : undefined;
    const deck = visual.timelineTrackDeck?.rows.filter(
      (row) => row.compositionId === compositionId,
    );
    const tracks = new Map(
      composition.tracks.map((track) => [
        track.id,
        {
          id: track.id,
          order: track.order,
          name: track.name ?? track.id,
          enabled: track.enabled,
          locked: track.locked === true,
          family: track.family ?? (track.kind === 'audio' ? 'audio' : 'visual'),
          muted: spike?.tracks.find(({ id }) => id === track.id)?.muted === true,
          solo: track.solo ?? spike?.tracks.find(({ id }) => id === track.id)?.solo === true,
        },
      ]),
    );
    for (const track of spike?.tracks ?? []) {
      if (tracks.has(track.id)) continue;
      tracks.set(track.id, {
        id: track.id,
        order: track.order,
        name: track.name ?? track.id,
        enabled: track.enabled,
        locked: track.locked === true,
        family: track.family ?? 'visual',
        muted: track.muted === true,
        solo: track.solo === true,
      });
    }
    if (deck !== undefined) {
      for (const { trackId, order, name, enabled, locked, family, solo } of deck) {
        tracks.set(trackId, {
          id: trackId,
          order,
          name,
          enabled,
          locked,
          family,
          muted: spike?.tracks.find(({ id }) => id === trackId)?.muted === true,
          solo: solo ?? tracks.get(trackId)?.solo ?? false,
        });
      }
    }

    const view =
      kind === 'track'
        ? [...tracks.values()].sort(
            (left, right) =>
              left.order - right.order || (left.id < right.id ? -1 : Number(left.id > right.id)),
          )
        : normalizeUniversalTimeline(visual)
            .items.filter(
              (item) =>
                item.compositionId === compositionId &&
                (flags.track === undefined || item.trackId === flags.track) &&
                (flags.clip === undefined || item.id === flags.clip) &&
                (startUs === undefined || item.startUs + item.durationUs > startUs) &&
                (endUs === undefined || item.startUs < endUs),
            )
            .map((item) => ({ ...item, endUs: item.startUs + item.durationUs }));

    if (flags.track !== undefined && !tracks.has(flags.track))
      throw new CommandFailure('TRACK_NOT_FOUND', 'No track matches the query.');
    if (flags.clip !== undefined && view.length === 0)
      throw new CommandFailure('CLIP_NOT_FOUND', 'No clip matches the query.');

    const total = view.length;
    const offset = cursor?.offset ?? 0;
    if (cursor !== undefined && offset >= total) throw usageFailure('The query cursor is invalid.');
    const items = view.slice(offset, offset + limit);
    const nextOffset = offset + items.length;
    const nextCursor = nextOffset >= total ? null : encodeCursor(head.revision, filter, nextOffset);
    const result = {
      version: 1,
      kind: kind === 'track' ? 'track-list' : 'timeline-query',
      projectId,
      baseRevision: head.revision,
      compositionId,
      timeUnit: 'microseconds',
      items,
      total,
      nextCursor,
    };
    if (flags.json) emitJson(result);
    else {
      for (const item of items) {
        if ('startUs' in item) {
          logLine(
            `${item.trackId} ${item.id} ${item.elementKind} ${item.startUs}–${item.endUs} μs`,
          );
        } else logLine(`${item.id} ${item.family} ${item.name}${item.locked ? ' (locked)' : ''}`);
      }
      logLine(`${items.length} of ${total} · revision ${head.revision}`);
      if (nextCursor !== null) logLine(`Next page: --cursor ${nextCursor}`);
    }
    return 0;
  } catch (error) {
    return reportFailure(error, flags.json, kind);
  }
}

/** Resolve folder heads under a retained binding; legacy studio callers stay synchronous. */
export async function handleFolderAwareTimelineQuery(
  kind: 'timeline' | 'track',
  args: readonly string[],
  flags: CliFlags,
): Promise<number> {
  try {
    const folder = await openSelectedFolder(
      folderProfile(flags.sqlitePath).catalogPath,
      flags.project,
      flags.projectFolder,
      'read-only',
    );
    if (!folder) return handleSavedTimelineQuery(kind, args, flags);
    try {
      const result = await withProjectFolderOperation(folder, folder.projectId, false, (db) =>
        readSavedProjectHeadFromDatabase(db, folder.projectId),
      );
      if (!result.ok)
        throw new CommandFailure(
          'PROJECT_FOLDER_' + result.code.toUpperCase().replaceAll('-', '_'),
          result.message,
        );
      if (!result.value)
        throw new CommandFailure('PROJECT_HEAD_NOT_FOUND', 'The saved project was not found.');
      return handleSavedTimelineQuery(
        kind,
        args,
        { ...flags, project: folder.projectId },
        result.value,
      );
    } finally {
      await folder.close();
    }
  } catch (error) {
    return reportFailure(error, flags.json, kind === 'track' ? 'track list' : 'timeline query');
  }
}
