import type { JoyProjectV1, SpikeProject } from '@joy-media/project-schema';
import { timelinePlaybackTracks } from './timeline-track-family.js';
import type { StudioMarkedRange } from './studio-marked-export.js';

/** Snapshot unambiguous selected root placements; overlap merges, touching ranges stay distinct. */
export function selectedRootExportRanges(
  timeline: SpikeProject,
  visual: JoyProjectV1,
  selectedIds: readonly string[],
): readonly StudioMarkedRange[] {
  const selected = new Set(selectedIds);
  if (selectedIds.length === 0 || selected.size !== selectedIds.length)
    throw new Error('Select one or more distinct clips on the root timeline.');
  const root = timeline.compositions[timeline.rootCompositionId];
  if (root === undefined) throw new Error('The root timeline is unavailable.');
  const placements = new Map<string, StudioMarkedRange>();
  const owners = new Map<string, string>();
  for (const track of timelinePlaybackTracks(root.id, root.tracks, visual)) {
    for (const clip of [...(track.classic?.clips ?? []), ...(track.creative?.clips ?? [])]) {
      if (!selected.has(clip.id)) continue;
      const range = { startUs: clip.startUs, endUs: clip.startUs + clip.durationUs };
      if (
        ![range.startUs, range.endUs].every(Number.isSafeInteger) ||
        range.startUs < 0 ||
        range.endUs <= range.startUs
      )
        throw new Error('A selected clip has an invalid timeline range.');
      const previous = placements.get(clip.id);
      const trackId = track.classic?.id ?? track.creative?.id ?? '';
      if (
        previous !== undefined &&
        (owners.get(clip.id) !== trackId ||
          previous.startUs !== range.startUs ||
          previous.endUs !== range.endUs)
      )
        throw new Error('A selected clip has ambiguous root timeline placements.');
      placements.set(clip.id, range);
      owners.set(clip.id, trackId);
    }
  }
  if (placements.size !== selectedIds.length)
    throw new Error('Select clips on the root timeline before exporting selected ranges.');
  const sorted = [...placements.values()].sort(
    (a, b) => a.startUs - b.startUs || a.endUs - b.endUs,
  );
  const ranges: StudioMarkedRange[] = [];
  for (const range of sorted) {
    const previous = ranges.at(-1);
    if (previous !== undefined && range.startUs < previous.endUs)
      ranges[ranges.length - 1] = {
        startUs: previous.startUs,
        endUs: Math.max(previous.endUs, range.endUs),
      };
    else ranges.push(range);
  }
  if (ranges.length > 20) throw new Error('Select at most 20 separate export ranges.');
  return Object.freeze(ranges.map((range) => Object.freeze(range)));
}

/** A prompt pauses at the same item; cancellation, stale ownership or failure stops the queue. */
export async function runSelectedRangeQueue(
  queue: {
    readonly ranges: readonly StudioMarkedRange[];
    index: number;
    readonly signal: AbortSignal;
  },
  current: () => boolean,
  run: (
    range: StudioMarkedRange,
    index: number,
  ) => Promise<'completed' | 'prompt' | 'failed' | undefined>,
): Promise<'completed' | 'prompt' | 'stopped'> {
  while (queue.index < queue.ranges.length) {
    if (queue.signal.aborted || !current()) return 'stopped';
    const result = await run(queue.ranges[queue.index]!, queue.index);
    if (queue.signal.aborted || !current()) return 'stopped';
    if (result === 'prompt') return 'prompt';
    if (result !== 'completed') return 'stopped';
    queue.index += 1;
  }
  return 'completed';
}
