import {
  frameStartUs,
  type JoyProjectV1,
  type Rational,
  type SpikeProject,
} from '@joy-media/project-schema';
import { planHeadlessFrames } from './export-frame-range.js';
import { exportVisibleObjectsAt } from './export-missing-media.js';
import {
  exportOccurrenceKey,
  exportTransitionOccurrenceAt,
  indexExportOccurrences,
} from './export-occurrences.js';
import { activeTransitionAt, transitionClipTimes } from './preview-frame-helpers.js';
import type { RootTimelineVideoClip } from './timeline-nested-playback.js';

export interface StudioMarkedRange {
  readonly startUs: number;
  readonly endUs: number;
}
export interface MarkedExportOwner {
  readonly projectId: string;
  readonly session: object;
  readonly rootId: string;
  readonly projectRevision: string;
  readonly historyRevision: number;
  readonly savedRevision: string | undefined;
}

export function markedExportOwnerMatches(a: MarkedExportOwner, b: MarkedExportOwner): boolean {
  return (
    a.projectId === b.projectId &&
    a.session === b.session &&
    a.rootId === b.rootId &&
    a.projectRevision === b.projectRevision &&
    a.historyRevision === b.historyRevision &&
    a.savedRevision === b.savedRevision
  );
}

export function planStudioMarkedExport(
  fullDurationUs: number,
  rate: Rational,
  range: StudioMarkedRange,
  legacyPreset: boolean,
) {
  const plan = planHeadlessFrames(
    fullDurationUs,
    rate,
    { startSeconds: range.startUs / 1_000_000, endSeconds: range.endUs / 1_000_000 },
    legacyPreset,
  );
  const sourceRange = plan.sourceRange;
  if (sourceRange === undefined) throw new Error('The marked export range is unavailable.');
  return { ...plan, sourceRange };
}

export function markedFrameTime(
  plan: ReturnType<typeof planStudioMarkedExport>,
  index: number,
  legacyPreset: boolean,
): number {
  const absoluteFrame = plan.firstFrame + index;
  return Math.min(
    plan.sourceRange.endUs - 1,
    legacyPreset
      ? Math.round((absoluteFrame * 1_000_000 * plan.rate.den) / plan.rate.num)
      : frameStartUs(absoluteFrame, plan.rate),
  );
}

/** Resolve only sources and image objects that can contribute to sampled range frames. */
export async function markedExportDependencies(input: {
  readonly project: JoyProjectV1;
  readonly timeline: SpikeProject;
  readonly clips: readonly RootTimelineVideoClip[];
  readonly hidden: ReadonlySet<string>;
  readonly revision?: string;
  readonly plan: ReturnType<typeof planStudioMarkedExport>;
  readonly legacyPreset: boolean;
  readonly audioStartUs?: number;
  readonly signal?: AbortSignal;
  readonly isCurrent?: () => boolean;
  readonly yieldControl?: () => Promise<void>;
}) {
  const { project, timeline, clips, hidden, revision, plan, legacyPreset } = input;
  const key = (clip: RootTimelineVideoClip) => exportOccurrenceKey(clip.compositionPath, revision);
  const check = () => {
    input.signal?.throwIfAborted();
    if (input.isCurrent?.() === false)
      throw new Error('The project changed during marked export preparation.');
  };
  const yieldControl =
    input.yieldControl ?? (() => new Promise<void>((resolve) => setTimeout(resolve, 0)));
  check();
  const audioKeys = new Set(
    clips
      .filter(
        (clip) =>
          clip.startUs < plan.sourceRange.endUs &&
          clip.startUs + clip.durationUs > (input.audioStartUs ?? plan.sourceRange.startUs),
      )
      .map(key),
  );
  const keys = new Set<string>();
  for (let clipIndex = 0; clipIndex < clips.length; clipIndex += 1) {
    if (clipIndex > 0 && clipIndex % 64 === 0) {
      await yieldControl();
      check();
    }
    const clip = clips[clipIndex]!;
    let low = 0;
    let high = plan.frameCount;
    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      if (markedFrameTime(plan, middle, legacyPreset) < clip.startUs) low = middle + 1;
      else high = middle;
    }
    if (
      low < plan.frameCount &&
      markedFrameTime(plan, low, legacyPreset) < clip.startUs + clip.durationUs
    )
      keys.add(key(clip));
  }
  const imageIds = new Set<string>();
  const occurrences = indexExportOccurrences(clips, revision);
  const paths = [
    ...new Map(
      clips
        .filter((clip) => clip.compositionPath.length > 1)
        .map((clip) => {
          const path = clip.compositionPath.slice(0, -1);
          return [JSON.stringify(path), path] as const;
        }),
    ).values(),
  ];
  const transitions = project.transitions ?? [];
  const clipTimes = transitions.length === 0 ? undefined : transitionClipTimes(timeline);
  let transitionChecks = 0;
  const hasImages = Object.values(project.visualObjects).some((object) => object.kind === 'image');
  if (hasImages || transitions.length > 0)
    for (let index = 0; index < plan.frameCount; index += 1) {
      if (index > 0 && index % 64 === 0) {
        await yieldControl();
        check();
      }
      const timeUs = markedFrameTime(plan, index, legacyPreset);
      if (hasImages)
        for (const object of exportVisibleObjectsAt(project, timeline, timeUs, hidden))
          if (object.kind === 'image') imageIds.add(object.id);
      if (transitions.length === 0) continue;
      const root = activeTransitionAt(project, timeUs, clipTimes!, hidden);
      for (const transition of transitions)
        for (const path of paths) {
          transitionChecks += 1;
          if (transitionChecks % 256 === 0) {
            await yieldControl();
            check();
          }
          const occurrence = exportTransitionOccurrenceAt(
            timeline,
            transition,
            path,
            occurrences,
            revision,
            timeUs,
          );
          if (occurrence !== undefined) {
            keys.add(key(occurrence.left));
            keys.add(key(occurrence.right));
          }
        }
      if (root !== undefined) {
        const occurrence = exportTransitionOccurrenceAt(
          timeline,
          root,
          [],
          occurrences,
          revision,
          timeUs,
        );
        if (occurrence !== undefined) {
          keys.add(key(occurrence.left));
          keys.add(key(occurrence.right));
        }
      }
      // Root composition-clip transitions can be rendered by the existing fallback.
      if (root !== undefined)
        for (const id of [root.leftClipId, root.rightClipId])
          for (let clipIndex = 0; clipIndex < clips.length; clipIndex += 1) {
            if (clipIndex > 0 && clipIndex % 256 === 0) {
              await yieldControl();
              check();
            }
            const clip = clips[clipIndex]!;
            if (clip.compositionPath[0] === id) keys.add(key(clip));
          }
    }
  check();
  return { keys, audioKeys, imageIds };
}
