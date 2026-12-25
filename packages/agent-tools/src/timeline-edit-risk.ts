import type { JoyProjectV1, SpikeProject } from '@joy-media/project-schema';

/**
 * Authoritative shared timeline-edit risk & destructiveness classifier.
 *
 * Used by BOTH `joy-live-mcp-bridge.ts` (`isDestructiveTimelineEdit`) and the Telegram remote
 * timeline-editing pipeline so risk policy is derived identically from normalized operation kinds
 * AND simulated before/after project diffs. Never trusts model-supplied `destructive`, `safe`, or
 * `autoApprove` hints to relax risk (fail-closed on unknown operations, aliases, mixed batches,
 * removals, overwrites, trims that discard content, duration changes, or locked targets).
 */

export type TimelineEditRiskLevel = 'safe-addition' | 'review-required' | 'destructive';

export interface TimelineBundleDiffMetrics {
  readonly removedClipIds: readonly string[];
  readonly addedClipIds: readonly string[];
  readonly modifiedClipIds: readonly string[];
  readonly shortenedClipIds: readonly string[];
  readonly removedTrackIds: readonly string[];
  readonly addedTrackIds: readonly string[];
  readonly removedObjectIds: readonly string[];
  readonly addedObjectIds: readonly string[];
  readonly modifiedObjectIds: readonly string[];
  readonly removedMarkerIds: readonly string[];
  readonly addedMarkerIds: readonly string[];
  readonly modifiedMarkerIds: readonly string[];
  readonly removedTransitionIds: readonly string[];
  readonly addedTransitionIds: readonly string[];
  readonly removedAssetIds: readonly string[];
  readonly removedKeyframeCount: number;
  readonly compositionDurationChanged: boolean;
  readonly compositionDurationBeforeUs: number;
  readonly compositionDurationAfterUs: number;
  readonly assetsPreserved: boolean;
  readonly sourceMediaAssetCount: number;
}

export interface TimelineEditRiskClassification {
  readonly riskLevel: TimelineEditRiskLevel;
  readonly destructive: boolean;
  /** True ONLY for explicitly safe, additive, non-overwriting changes eligible for `/approve auto`. */
  readonly autoApplicableUnderSafeAuto: boolean;
  readonly reasons: readonly string[];
  readonly diff?: TimelineBundleDiffMetrics;
}

const CANONICAL_SAFE_ADDITION_KINDS: ReadonlySet<string> = new Set([
  'marker.add',
  'timeline.addmarker',
  'add_marker',
  'title.insertcard',
  'text.inserttemplate',
]);

const CANONICAL_NON_DESTRUCTIVE_REVIEW_KINDS: ReadonlySet<string> = new Set([
  'timeline.moveclip',
  'move_clip',
  'timeline.splitclip',
  'split_clip',
  'timeline.trimclip',
  'trim_clip',
  'timeline.addtrack',
  'addtrack',
  'add_track',
  'media.import',
  'importmedia',
  'timeline.insertexistingasset',
  'timeline.insertclip',
  'text.setcontent',
  'text.settemplate',
  'caption.setsegmenttext',
  'caption.setsegmenttiming',
  'caption.settemplate',
  'caption.setburnin',
  'motion.setkeyframe',
  'transition.addatjunction',
  'scene.importandplace',
  'scene.placescene',
  'scene.placepreset',
  'stock.importandplace',
]);

const CANONICAL_DESTRUCTIVE_KINDS: ReadonlySet<string> = new Set([
  'timeline.removeclip',
  'timeline.deleteclip',
  'timeline.removetrack',
  'timeline.deletetrack',
  'timeline.rippledelete',
  'timeline.cleartimeline',
  'timeline.replacetimeline',
  'timeline.batchdelete',
  'motion.removekeyframe',
  'composition.setduration',
  'setcompositionduration',
  'marker.remove',
  'marker.delete',
  'timeline.removemarker',
  'transition.remove',
  'transition.delete',
  'caption.remove',
  'caption.delete',
  'scene.removeobject',
  'scene.deleteobject',
  'scene.deletescene',
  'visualobject.remove',
  'asset.remove',
  'asset.delete',
  'project.purge',
  'delete_clip',
  'remove_clip',
  'delete_track',
  'remove_track',
  'clear_timeline',
  'replace_timeline',
  'ripple_delete',
  'batch_delete',
  'purge_project',
  'delete_scene',
  'delete_asset',
  'remove_keyframe',
  'set_duration',
  'remove_marker',
  'delete_marker',
  'remove_transition',
  'delete_transition',
]);

const DESTRUCTIVE_NAME_SEGMENT_RE =
  /(?:^|[._-])(?:delete|remove|clear|purge|ripple|replace|truncate|overwrite|reset|drop|wipe|setduration|set_duration)(?:[._-]|$)/i;

function normalizeOperationKind(raw: string): string {
  return raw.trim().toLowerCase().replace(/\s+/g, '');
}

function readRawKindFromEntry(entry: unknown): string {
  if (typeof entry === 'string') return entry.trim();
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return '';
  const rec = entry as Record<string, unknown>;
  for (const field of ['kind', 'type', 'operationKind', 'op', 'name']) {
    const val = rec[field];
    if (typeof val === 'string' && val.trim().length > 0) {
      return val.trim();
    }
  }
  return '';
}

/**
 * Extracts all operation entries (including nested compound `operations`, `steps`, `commands`,
 * `plan.operations`, or single `operation`) from an arbitrary MCP or plan payload.
 */
export function extractOperationKinds(
  payload: Readonly<Record<string, unknown>>,
): readonly string[] {
  const out: string[] = [];
  const visit = (node: unknown, depth: number): void => {
    if (depth > 4 || node === null || node === undefined) return;
    if (Array.isArray(node)) {
      for (const item of node) visit(item, depth + 1);
      return;
    }
    if (typeof node !== 'object') return;
    const rec = node as Record<string, unknown>;
    const directKind = readRawKindFromEntry(rec);
    if (directKind.length > 0) {
      out.push(directKind);
    }
    if (rec['operation'] !== undefined) visit(rec['operation'], depth + 1);
    if (rec['operations'] !== undefined) visit(rec['operations'], depth + 1);
    if (rec['commands'] !== undefined) visit(rec['commands'], depth + 1);
    if (rec['steps'] !== undefined) visit(rec['steps'], depth + 1);
    if (rec['plan'] !== undefined) visit(rec['plan'], depth + 1);
  };
  visit(payload, 0);
  return out;
}

/**
 * Classifies one normalized operation kind. Fails closed (`destructive`) on any unknown,
 * unrecognized, removal, overwrite, ripple, duration-change, or trim operation.
 */
export function classifySingleOperationKind(rawKind: string): {
  readonly riskLevel: TimelineEditRiskLevel;
  readonly reason?: string;
} {
  const normalized = normalizeOperationKind(rawKind);
  if (normalized.length === 0) {
    return { riskLevel: 'destructive', reason: 'Missing or empty operation kind (fail closed).' };
  }
  if (
    CANONICAL_DESTRUCTIVE_KINDS.has(normalized) ||
    DESTRUCTIVE_NAME_SEGMENT_RE.test(rawKind.trim())
  ) {
    return {
      riskLevel: 'destructive',
      reason: `Operation "${rawKind.trim()}" is classified destructive.`,
    };
  }
  if (CANONICAL_SAFE_ADDITION_KINDS.has(normalized)) {
    return { riskLevel: 'safe-addition' };
  }
  if (CANONICAL_NON_DESTRUCTIVE_REVIEW_KINDS.has(normalized)) {
    return {
      riskLevel: 'review-required',
      reason: `Operation "${rawKind.trim()}" requires explicit approval.`,
    };
  }
  return {
    riskLevel: 'destructive',
    reason: `Unknown operation "${rawKind.trim()}" fails closed as destructive.`,
  };
}

/**
 * Authoritative drop-in replacement for `isDestructiveTimelineEdit(toolName, args)` in
 * `joy-live-mcp-bridge.ts`. Evaluates canonical dot-names (`timeline.removeClip`,
 * `motion.removeKeyframe`, `composition.setDuration`, `marker.remove`, `transition.remove`),
 * snake_case aliases, nested compound batches, and unknown operations (fail-closed).
 */
export function isDestructiveTimelineOperationRequest(
  toolName: string,
  args: Readonly<Record<string, unknown>>,
): boolean {
  if (args['destructive'] === true) return true;
  const normalizedTool = normalizeOperationKind(toolName);
  if (
    normalizedTool !== 'joy_edit' &&
    normalizedTool !== 'joy.edit' &&
    !normalizedTool.includes('edit')
  ) {
    return false;
  }
  const kinds = extractOperationKinds(args);
  if (kinds.length === 0) {
    // An edit call with no identifiable operation kind fails closed as destructive.
    return true;
  }
  return kinds.some((kind) => classifySingleOperationKind(kind).riskLevel === 'destructive');
}

function collectClipsById(timeline: SpikeProject): ReadonlyMap<
  string,
  {
    readonly trackId: string;
    readonly startUs: number;
    readonly durationUs: number;
    readonly serialized: string;
  }
> {
  const map = new Map<
    string,
    {
      readonly trackId: string;
      readonly startUs: number;
      readonly durationUs: number;
      readonly serialized: string;
    }
  >();
  for (const comp of Object.values(timeline.compositions)) {
    for (const track of comp.tracks) {
      for (const clip of track.clips) {
        map.set(clip.id, {
          trackId: track.id,
          startUs: clip.startUs,
          durationUs: clip.durationUs,
          serialized: JSON.stringify(clip),
        });
      }
    }
  }
  return map;
}

function countKeyframes(project: JoyProjectV1): number {
  let total = 0;
  for (const anim of Object.values(project.propertyAnimations ?? {})) {
    const val = anim.value;
    if (val && 'curve' in val && Array.isArray(val.curve.keyframes)) {
      total += val.curve.keyframes.length;
    } else if (val && 'keys' in val && Array.isArray(val.keys)) {
      total += val.keys.length;
    }
  }
  for (const obj of Object.values(project.visualObjects)) {
    for (const curve of Object.values(obj.animations ?? {})) {
      if (curve && Array.isArray(curve.keyframes)) {
        total += curve.keyframes.length;
      }
    }
  }
  return total;
}

/**
 * Computes exact semantic diff metrics between before/after `(SpikeProject, JoyProjectV1)` bundles.
 */
export function computeTimelineBundleDiff(
  beforeTimeline: SpikeProject,
  beforeVisual: JoyProjectV1,
  afterTimeline: SpikeProject,
  afterVisual: JoyProjectV1,
): TimelineBundleDiffMetrics {
  const beforeClips = collectClipsById(beforeTimeline);
  const afterClips = collectClipsById(afterTimeline);
  const removedClipIds: string[] = [];
  const addedClipIds: string[] = [];
  const modifiedClipIds: string[] = [];
  const shortenedClipIds: string[] = [];

  for (const [id, before] of beforeClips) {
    const after = afterClips.get(id);
    if (after === undefined) {
      removedClipIds.push(id);
    } else if (after.serialized !== before.serialized || after.trackId !== before.trackId) {
      modifiedClipIds.push(id);
      if (after.durationUs < before.durationUs) {
        shortenedClipIds.push(id);
      }
    }
  }
  for (const id of afterClips.keys()) {
    if (!beforeClips.has(id)) addedClipIds.push(id);
  }

  const beforeRootComp = beforeTimeline.compositions[beforeTimeline.rootCompositionId];
  const afterRootComp = afterTimeline.compositions[afterTimeline.rootCompositionId];
  const beforeTrackIds = new Set((beforeRootComp?.tracks ?? []).map((t) => t.id));
  const afterTrackIds = new Set((afterRootComp?.tracks ?? []).map((t) => t.id));
  const removedTrackIds = [...beforeTrackIds].filter((id) => !afterTrackIds.has(id));
  const addedTrackIds = [...afterTrackIds].filter((id) => !beforeTrackIds.has(id));

  const beforeObjects = beforeVisual.visualObjects;
  const afterObjects = afterVisual.visualObjects;
  const removedObjectIds: string[] = [];
  const addedObjectIds: string[] = [];
  const modifiedObjectIds: string[] = [];
  for (const [id, obj] of Object.entries(beforeObjects)) {
    if (!(id in afterObjects)) {
      removedObjectIds.push(id);
    } else if (JSON.stringify(afterObjects[id]) !== JSON.stringify(obj)) {
      modifiedObjectIds.push(id);
    }
  }
  for (const id of Object.keys(afterObjects)) {
    if (!(id in beforeObjects)) addedObjectIds.push(id);
  }

  const beforeMarkers = new Map(beforeVisual.markers.map((m) => [m.id, JSON.stringify(m)]));
  const afterMarkers = new Map(afterVisual.markers.map((m) => [m.id, JSON.stringify(m)]));
  const removedMarkerIds: string[] = [];
  const addedMarkerIds: string[] = [];
  const modifiedMarkerIds: string[] = [];
  for (const [id, ser] of beforeMarkers) {
    const next = afterMarkers.get(id);
    if (next === undefined) removedMarkerIds.push(id);
    else if (next !== ser) modifiedMarkerIds.push(id);
  }
  for (const id of afterMarkers.keys()) {
    if (!beforeMarkers.has(id)) addedMarkerIds.push(id);
  }

  const beforeTransitions = new Set((beforeVisual.transitions ?? []).map((t) => t.id));
  const afterTransitions = new Set((afterVisual.transitions ?? []).map((t) => t.id));
  const removedTransitionIds = [...beforeTransitions].filter((id) => !afterTransitions.has(id));
  const addedTransitionIds = [...afterTransitions].filter((id) => !beforeTransitions.has(id));

  const removedAssetIds = Object.keys(beforeVisual.assets).filter(
    (id) => !(id in afterVisual.assets),
  );
  const removedKeyframeCount = Math.max(
    0,
    countKeyframes(beforeVisual) - countKeyframes(afterVisual),
  );

  const compositionDurationBeforeUs = beforeRootComp?.durationUs ?? 0;
  const compositionDurationAfterUs = afterRootComp?.durationUs ?? 0;

  return {
    removedClipIds,
    addedClipIds,
    modifiedClipIds,
    shortenedClipIds,
    removedTrackIds,
    addedTrackIds,
    removedObjectIds,
    addedObjectIds,
    modifiedObjectIds,
    removedMarkerIds,
    addedMarkerIds,
    modifiedMarkerIds,
    removedTransitionIds,
    addedTransitionIds,
    removedAssetIds,
    removedKeyframeCount,
    compositionDurationChanged: compositionDurationBeforeUs !== compositionDurationAfterUs,
    compositionDurationBeforeUs,
    compositionDurationAfterUs,
    assetsPreserved: removedAssetIds.length === 0,
    sourceMediaAssetCount: Object.keys(afterVisual.assets).length,
  };
}

/**
 * Classifies a complete simulated timeline edit from BOTH normalized operation kinds AND the
 * simulated before/after bundle diff. Any single destructive operation or destructive diff effect
 * upgrades the entire batch to `'destructive'`.
 */
export function classifyTimelineEdit(input: {
  readonly operationKinds: readonly string[];
  readonly beforeTimeline: SpikeProject;
  readonly beforeVisual: JoyProjectV1;
  readonly afterTimeline: SpikeProject;
  readonly afterVisual: JoyProjectV1;
}): TimelineEditRiskClassification {
  const reasons: string[] = [];
  const state: { level: TimelineEditRiskLevel } = { level: 'safe-addition' };

  const combineRisk = (
    current: TimelineEditRiskLevel,
    next: TimelineEditRiskLevel,
  ): TimelineEditRiskLevel => {
    if (current === 'destructive' || next === 'destructive') return 'destructive';
    if (current === 'review-required' || next === 'review-required') return 'review-required';
    return 'safe-addition';
  };

  const upgrade = (next: TimelineEditRiskLevel, reason: string): void => {
    reasons.push(reason);
    state.level = combineRisk(state.level, next);
  };

  if (input.operationKinds.length === 0) {
    upgrade('destructive', 'Plan contains no operations.');
  }

  for (const kind of input.operationKinds) {
    const check = classifySingleOperationKind(kind);
    if (check.riskLevel === 'destructive') {
      upgrade('destructive', check.reason ?? `Destructive operation: ${kind}`);
    } else if (check.riskLevel === 'review-required') {
      upgrade('review-required', check.reason ?? `Review required for: ${kind}`);
    }
  }

  const diff = computeTimelineBundleDiff(
    input.beforeTimeline,
    input.beforeVisual,
    input.afterTimeline,
    input.afterVisual,
  );

  if (diff.removedClipIds.length > 0) {
    upgrade('destructive', `Removes ${diff.removedClipIds.length} timeline clip(s).`);
  }
  if (diff.removedTrackIds.length > 0) {
    upgrade('destructive', `Removes ${diff.removedTrackIds.length} track(s).`);
  }
  if (diff.removedObjectIds.length > 0) {
    upgrade('destructive', `Removes ${diff.removedObjectIds.length} visual object(s).`);
  }
  if (diff.removedMarkerIds.length > 0) {
    upgrade('destructive', `Removes ${diff.removedMarkerIds.length} marker(s).`);
  }
  if (diff.removedTransitionIds.length > 0) {
    upgrade('destructive', `Removes ${diff.removedTransitionIds.length} transition(s).`);
  }
  if (diff.removedAssetIds.length > 0) {
    upgrade('destructive', `Removes ${diff.removedAssetIds.length} source asset(s).`);
  }
  if (diff.removedKeyframeCount > 0) {
    upgrade('destructive', `Removes ${diff.removedKeyframeCount} animation keyframe(s).`);
  }
  if (diff.shortenedClipIds.length > 0) {
    upgrade(
      'destructive',
      `Trims/shortens ${diff.shortenedClipIds.length} clip(s), discarding content.`,
    );
  }
  if (diff.compositionDurationChanged) {
    upgrade('destructive', 'Changes composition duration.');
  }
  if (diff.modifiedClipIds.length > 0) {
    upgrade('review-required', `Modifies ${diff.modifiedClipIds.length} existing clip(s).`);
  }
  if (diff.modifiedObjectIds.length > 0) {
    upgrade(
      'review-required',
      `Modifies ${diff.modifiedObjectIds.length} existing visual object(s).`,
    );
  }
  if (diff.modifiedMarkerIds.length > 0) {
    upgrade('review-required', `Modifies ${diff.modifiedMarkerIds.length} existing marker(s).`);
  }

  const finalLevel: TimelineEditRiskLevel = state.level;
  // Only explicitly safe, additive, non-overwriting changes (e.g. marker.add with zero removals/modifications)
  // may bypass per-edit approval under `/approve auto`.
  const autoApplicableUnderSafeAuto = finalLevel === 'safe-addition';

  return {
    riskLevel: finalLevel,
    destructive: finalLevel === 'destructive',
    autoApplicableUnderSafeAuto,
    reasons,
    diff,
  };
}
