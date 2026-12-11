import type { ProjectHead } from '@joy-media/project-persistence/desktop';
import type { ProjectDocumentBundle } from '@joy-media/project-persistence';
import {
  canonicalBindingKey,
  normalizePropertyAnimations,
  normalizeUniversalTimeline,
  normalizePlaybackRate,
  validateSpikeProject,
  validateJoyProjectV1,
  type PropertyBindingV2,
  type AnimationValueV2,
  type TransitionV1,
  type JoyProjectV1,
} from '@joy-media/project-schema';
import {
  applyPropertyAnimationCommand,
  assertVisualObjectOwnerLocks,
  VisualObjectOwnerLockError,
} from '@joy-media/property-system';
import {
  getTransitionShader,
  LEGACY_TRANSITION_ALIASES,
  listTransitionShaders,
  listTransitionUniformDescriptors,
  mergeTransitionParams,
  resolveTransitionShaderId,
  transitionLocalTimeRange,
  type TransitionParamValue,
} from '@joy-media/transition-shaders';
import type { CliFlags } from '../cli.js';
import { CommandFailure } from '../utils/project-loader.js';

export const TRANSITION_EDIT_POLICY = 'joy-media-cli-transition-catalog-v1';
export interface TransitionAddOperation {
  readonly kind: 'transition.addAtJunction';
  readonly compositionId: string;
  readonly trackId: string;
  readonly outgoingClipId: string;
  readonly incomingClipId: string;
  readonly transitionId: string;
  readonly durationUs: number;
}
export type TransitionEditOperation =
  | TransitionAddOperation
  | { readonly kind: 'transition.remove'; readonly transitionId: string }
  | {
      readonly kind: 'transition.setPreset';
      readonly transitionId: string;
      readonly presetId: string;
    }
  | {
      readonly kind: 'transition.setParam';
      readonly transitionId: string;
      readonly paramKey: string;
      readonly value: number;
    }
  | {
      readonly kind: 'transition.setKeyframe';
      readonly transitionId: string;
      readonly propertyId: string;
      readonly timeUs: number;
      readonly value: number;
    }
  | {
      readonly kind: 'transition.removeKeyframe';
      readonly transitionId: string;
      readonly propertyId: string;
      readonly timeUs: number;
    };

const KINDS = [
  'transition.addAtJunction',
  'transition.remove',
  'transition.setPreset',
  'transition.setParam',
  'transition.setKeyframe',
  'transition.removeKeyframe',
] as const;
export function isTransitionOperationKind(
  value: unknown,
): value is TransitionEditOperation['kind'] {
  return typeof value === 'string' && (KINDS as readonly string[]).includes(value);
}
export function isTransitionOperation(value: {
  readonly kind: string;
}): value is TransitionEditOperation {
  return isTransitionOperationKind(value.kind);
}
function fail(code: string, message: string): never {
  throw new CommandFailure(code, message, 2);
}
function identifier(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9:._-]{0,255}$/u.test(value);
}
function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function nonnegative(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}
function positive(value: unknown): value is number {
  return nonnegative(value) && value > 0;
}
function finite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}
function seconds(value: number | undefined): number | undefined {
  if (!finite(value) || value < 0) return undefined;
  const result = Math.round(value * 1_000_000);
  return nonnegative(result) ? result : undefined;
}
function numericJson(value: string | undefined): number {
  if (value === undefined || value.length > 128)
    return fail('EDIT_TRANSITION_PARAMETER_INVALID', 'Supply one finite JSON number.');
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return fail('EDIT_TRANSITION_PARAMETER_INVALID', 'Supply one finite JSON number.');
  }
  if (!finite(parsed))
    return fail('EDIT_TRANSITION_PARAMETER_INVALID', 'Supply one finite JSON number.');
  return parsed;
}
function preset(value: string): string {
  const entry = getTransitionShader(value);
  if (entry === undefined)
    return fail(
      'EDIT_TRANSITION_BACKEND_UNSUPPORTED',
      'Choose a known preset from catalog list transitions.',
    );
  return entry.id;
}
function numericDefaults(type: string): Record<string, number> {
  const entry = getTransitionShader(type);
  if (entry === undefined)
    return fail('EDIT_TRANSITION_BACKEND_UNSUPPORTED', 'The saved transition preset is unknown.');
  return Object.fromEntries(
    Object.entries(entry.defaultParams).filter(
      (item): item is [string, number] => typeof item[1] === 'number',
    ),
  );
}

export function assertTransitionArguments(
  flags: CliFlags,
  controls: readonly (keyof CliFlags)[],
): void {
  if ((flags.repeatedOptions?.length ?? 0) > 0)
    fail(
      'EDIT_TRANSITION_ARGUMENT_INVALID',
      'Transition options must not be repeated: ' +
        flags.repeatedOptions!.map((name) => '--' + name).join(', '),
    );
  const common: readonly (keyof CliFlags)[] = [
    'project',
    'sqlitePath',
    'expectedRevision',
    'json',
    'machine',
    'apply',
  ];
  if (
    Object.entries(flags).some(
      ([key, value]) =>
        value !== undefined &&
        value !== false &&
        !(key === 'repeatedOptions' && Array.isArray(value) && value.length === 0) &&
        !common.includes(key as keyof CliFlags) &&
        !controls.includes(key as keyof CliFlags),
    )
  )
    fail(
      'EDIT_TRANSITION_ARGUMENT_INVALID',
      'This transition route does not accept one of the supplied target or control flags.',
    );
}
export function parseTransitionOperation(
  args: readonly string[],
  flags: CliFlags,
  head: ProjectHead,
): TransitionEditOperation | undefined {
  const kind = args[1];
  if (!isTransitionOperationKind(kind)) return undefined;
  const controls: readonly (keyof CliFlags)[] =
    kind === 'transition.addAtJunction'
      ? ['track', 'duration', 'preset']
      : kind === 'transition.setPreset'
        ? ['preset']
        : kind === 'transition.setParam'
          ? ['param', 'paramValue']
          : kind === 'transition.setKeyframe'
            ? ['param', 'paramValue', 'at']
            : kind === 'transition.removeKeyframe'
              ? ['param', 'at']
              : [];
  assertTransitionArguments(flags, controls);
  if (kind === 'transition.addAtJunction') {
    const durationUs = seconds(flags.duration);
    if (
      args.length !== 4 ||
      !identifier(args[2]) ||
      !identifier(args[3]) ||
      args[2] === args[3] ||
      !identifier(flags.track) ||
      !positive(durationUs)
    )
      return fail(
        'EDIT_TRANSITION_ARGUMENT_INVALID',
        'Use transition.addAtJunction <left> <right> --track <id> --duration <seconds> [--preset <catalog-id>].',
      );
    return {
      kind,
      compositionId: head.bundle.timeline.rootCompositionId,
      trackId: flags.track,
      outgoingClipId: args[2],
      incomingClipId: args[3],
      transitionId: preset(flags.preset ?? 'gl:fade'),
      durationUs,
    };
  }
  const transitionId = args[2];
  if (args.length !== 3 || !identifier(transitionId))
    return fail('EDIT_TRANSITION_ARGUMENT_INVALID', 'Choose one exact saved transition ID.');
  if (kind === 'transition.remove') return { kind, transitionId };
  if (kind === 'transition.setPreset') {
    if (flags.preset === undefined)
      return fail('EDIT_TRANSITION_ARGUMENT_INVALID', 'Supply --preset <catalog-id>.');
    return { kind, transitionId, presetId: preset(flags.preset) };
  }
  if (!identifier(flags.param))
    return fail('EDIT_TRANSITION_ARGUMENT_INVALID', 'Supply one declared --param <name>.');
  if (kind === 'transition.setParam')
    return { kind, transitionId, paramKey: flags.param, value: numericJson(flags.paramValue) };
  const timeUs = seconds(flags.at);
  if (timeUs === undefined)
    return fail('EDIT_TRANSITION_ARGUMENT_INVALID', 'Supply --at <transition-local-seconds>.');
  return kind === 'transition.setKeyframe'
    ? { kind, transitionId, propertyId: flags.param, timeUs, value: numericJson(flags.paramValue) }
    : { kind, transitionId, propertyId: flags.param, timeUs };
}

export function readTransitionOperation(value: unknown): TransitionEditOperation | undefined {
  if (!record(value) || !isTransitionOperationKind(value.kind)) return undefined;
  const size = Object.keys(value).length;
  const kind = value.kind;
  if (
    kind === 'transition.addAtJunction' &&
    size === 7 &&
    identifier(value.compositionId) &&
    identifier(value.trackId) &&
    identifier(value.outgoingClipId) &&
    identifier(value.incomingClipId) &&
    value.outgoingClipId !== value.incomingClipId &&
    typeof value.transitionId === 'string' &&
    getTransitionShader(value.transitionId)?.id === value.transitionId &&
    positive(value.durationUs)
  )
    return {
      kind,
      compositionId: value.compositionId,
      trackId: value.trackId,
      outgoingClipId: value.outgoingClipId,
      incomingClipId: value.incomingClipId,
      transitionId: value.transitionId,
      durationUs: value.durationUs,
    };
  if (!identifier(value.transitionId)) return undefined;
  if (kind === 'transition.remove' && size === 2) return { kind, transitionId: value.transitionId };
  if (
    kind === 'transition.setPreset' &&
    size === 3 &&
    typeof value.presetId === 'string' &&
    getTransitionShader(value.presetId)?.id === value.presetId
  )
    return { kind, transitionId: value.transitionId, presetId: value.presetId };
  if (
    kind === 'transition.setParam' &&
    size === 4 &&
    identifier(value.paramKey) &&
    finite(value.value)
  )
    return { kind, transitionId: value.transitionId, paramKey: value.paramKey, value: value.value };
  if (!identifier(value.propertyId) || !nonnegative(value.timeUs)) return undefined;
  if (kind === 'transition.setKeyframe' && size === 5 && finite(value.value))
    return {
      kind,
      transitionId: value.transitionId,
      propertyId: value.propertyId,
      timeUs: value.timeUs,
      value: value.value,
    };
  if (kind === 'transition.removeKeyframe' && size === 4)
    return {
      kind,
      transitionId: value.transitionId,
      propertyId: value.propertyId,
      timeUs: value.timeUs,
    };
  return undefined;
}

export function transitionCatalogEntries() {
  return listTransitionShaders().map((entry) => ({
    id: entry.id,
    name: entry.label,
    description: entry.description,
    category: entry.category,
    defaultParams: entry.defaultParams,
    uniformTypes: entry.paramsTypes,
    controls: listTransitionUniformDescriptors(entry.id).filter(
      (item) => item.animatable && item.type === 'float',
    ),
    aliases: Object.entries(LEGACY_TRANSITION_ALIASES)
      .filter(([, id]) => id === entry.id)
      .map(([alias]) => alias),
    entryPoint: 'Desktop Transitions; CLI and Studio prepared transition edits',
    routes: [...KINDS],
    keyframes: {
      read: 'edit transition-keyframes',
      timeDomain: 'transition-local',
      interpolation: 'linear',
    },
    renderEvidence:
      'Shared catalog metadata; final-candidate preview/export validation is separate.',
  }));
}

function stringRecord(value: unknown): Record<string, string> {
  if (!record(value)) return {};
  return Object.fromEntries(
    Object.entries(value).filter((item): item is [string, string] => typeof item[1] === 'string'),
  );
}

function resolveTransitionPair(
  head: ProjectHead,
  operation: TransitionAddOperation,
  editing = true,
) {
  const timeline = head.bundle.timeline;
  const visual = head.bundle.visual;
  const compositionId = timeline.rootCompositionId;
  const timelineComposition = timeline.compositions[compositionId];
  const visualComposition = visual.compositions[compositionId];
  if (
    timeline.schemaVersion !== 0 ||
    compositionId !== operation.compositionId ||
    visual.rootCompositionId !== compositionId ||
    timelineComposition === undefined ||
    visualComposition === undefined ||
    timelineComposition.id !== compositionId ||
    visualComposition.id !== compositionId ||
    timelineComposition.width !== visualComposition.width ||
    timelineComposition.height !== visualComposition.height ||
    timelineComposition.durationUs !== visualComposition.durationUs ||
    timelineComposition.frameRate.num !== visualComposition.frameRate.num ||
    timelineComposition.frameRate.den !== visualComposition.frameRate.den ||
    validateSpikeProject(timeline).length > 0
  )
    throw new CommandFailure(
      'EDIT_TRANSITION_SCOPE_MISMATCH',
      'A transition requires matching validated saved timeline and visual roots.',
      2,
    );

  const timelineTrackMatches = timelineComposition.tracks.filter(
    (track) => track.id === operation.trackId,
  );
  const timelineTrack = timelineTrackMatches[0];
  if (
    timelineTrackMatches.length !== 1 ||
    timelineTrack === undefined ||
    timelineTrack.kind !== 'video' ||
    (timelineTrack.family ?? 'visual') !== 'visual'
  )
    throw new CommandFailure(
      'EDIT_TRANSITION_SCOPE_MISMATCH',
      'A transition requires one saved visual root track.',
      2,
    );
  const deckRows = visual.timelineTrackDeck?.rows.filter(
    (row) => row.compositionId === compositionId && row.trackId === operation.trackId,
  );
  if (deckRows !== undefined && deckRows.length > 1)
    throw new CommandFailure(
      'EDIT_TRANSITION_SCOPE_MISMATCH',
      'The saved editor deck contains duplicate target rows.',
      2,
    );
  const deckRow = deckRows?.[0];
  if (
    editing &&
    (timelineTrack.locked === true ||
      deckRow?.locked === true ||
      timelineTrack.enabled === false ||
      deckRow?.enabled === false)
  )
    throw new CommandFailure(
      timelineTrack.locked === true || deckRow?.locked === true
        ? 'EDIT_TRACK_LOCKED'
        : 'EDIT_TRACK_DISABLED',
      `The target visual track is ${timelineTrack.locked === true || deckRow?.locked === true ? 'locked' : 'disabled'}.`,
      2,
    );
  if (
    deckRow !== undefined &&
    (deckRow.family !== 'visual' ||
      deckRow.order !== timelineTrack.order ||
      deckRow.enabled !== timelineTrack.enabled)
  )
    throw new CommandFailure(
      'EDIT_TRANSITION_SCOPE_MISMATCH',
      'The saved editor deck disagrees with the target visual track.',
      2,
    );
  const visualTracks = visualComposition.tracks.filter((track) => track.id === operation.trackId);
  if (visualTracks.length > 1)
    throw new CommandFailure(
      'EDIT_TRANSITION_SCOPE_MISMATCH',
      'The saved visual document has an ambiguous target track.',
      2,
    );
  const visualTrack = visualTracks[0];
  if (
    visualTrack !== undefined &&
    (visualTrack.kind !== 'video' ||
      (visualTrack.family ?? 'visual') !== 'visual' ||
      (editing && visualTrack.locked === true) ||
      visualTrack.enabled !== timelineTrack.enabled ||
      visualTrack.order !== timelineTrack.order)
  )
    throw new CommandFailure(
      visualTrack?.locked === true ? 'EDIT_TRACK_LOCKED' : 'EDIT_TRANSITION_SCOPE_MISMATCH',
      visualTrack?.locked === true
        ? `Unlock track "${operation.trackId}" before editing it.`
        : 'The saved visual track disagrees with the target native track.',
      2,
    );

  const pair = [operation.outgoingClipId, operation.incomingClipId] as const;
  const timelineTargets = pair.map((clipId) =>
    Object.values(timeline.compositions).flatMap((composition) =>
      composition.tracks.flatMap((track) =>
        track.clips.flatMap((clip) => (clip.id === clipId ? [{ composition, track, clip }] : [])),
      ),
    ),
  );
  if (
    timelineTargets.some(
      (matches) =>
        matches.length !== 1 ||
        matches[0]?.composition.id !== compositionId ||
        matches[0]?.track.id !== operation.trackId ||
        matches[0]?.clip.kind !== 'video',
    )
  )
    throw new CommandFailure(
      'EDIT_TRANSITION_SCOPE_MISMATCH',
      'Choose two unique ordinary visual clips on the saved root track.',
      2,
    );
  const clips = timelineTargets.map((matches) => matches[0]!.clip);
  const [outgoing, incoming] = clips;
  if (outgoing?.kind !== 'video' || incoming?.kind !== 'video')
    throw new CommandFailure(
      'EDIT_TRANSITION_SCOPE_MISMATCH',
      'Transitions support ordinary video-schema asset placements only.',
      2,
    );
  const outgoingEndUs = outgoing.startUs + outgoing.durationUs;
  const incomingEndUs = incoming.startUs + incoming.durationUs;
  if (
    !positive(operation.durationUs) ||
    ![outgoing.startUs, incoming.startUs].every(nonnegative) ||
    ![outgoing.durationUs, incoming.durationUs].every(positive) ||
    !Number.isSafeInteger(outgoingEndUs) ||
    !Number.isSafeInteger(incomingEndUs)
  )
    fail(
      'EDIT_TRANSITION_DURATION_INVALID',
      'Transition and clip times must be valid integer microseconds.',
    );
  if (
    outgoing.id === incoming.id ||
    incoming.startUs <= outgoing.startUs ||
    incoming.startUs - outgoingEndUs > 1_000
  )
    fail(
      'EDIT_TRANSITION_JUNCTION_INVALID',
      'Choose ordered touching or overlapping visual clips, with at most 1ms rounding gap.',
    );
  const adjacent = (row: readonly { readonly id: string; readonly startUs: number }[]) => {
    const ordered = [...row].sort((left, right) => left.startUs - right.startUs);
    const index = ordered.findIndex((clip) => clip.id === outgoing.id);
    return index >= 0 && ordered[index + 1]?.id === incoming.id;
  };
  if (!adjacent(timelineTrack.clips))
    fail(
      'EDIT_TRANSITION_JUNCTION_INVALID',
      'Choose consecutive clips in the saved visual row, as offered by Desktop Transitions.',
    );
  const assets = [visual.assets[outgoing.assetId], visual.assets[incoming.assetId]];
  if (
    assets.some(
      (asset) => asset === undefined || (asset.kind !== 'video' && asset.kind !== 'image'),
    )
  )
    throw new CommandFailure(
      'EDIT_TRANSITION_MEDIA_MISMATCH',
      'Both clips must reference published video or image assets in the saved project.',
      2,
    );

  const persistedItems =
    visual.universalTimeline?.items ?? normalizeUniversalTimeline(visual).document.items;

  const visualClipMatches = pair.map((clipId) =>
    Object.values(visual.compositions).flatMap((composition) =>
      composition.tracks.flatMap((track) =>
        track.clips.flatMap((clip) => (clip.id === clipId ? [{ composition, track, clip }] : [])),
      ),
    ),
  );
  const visualTwinCount = visualClipMatches.reduce((sum, matches) => sum + matches.length, 0);
  if (visualTwinCount !== 0 && visualTwinCount !== pair.length)
    throw new CommandFailure(
      'EDIT_TRANSITION_SCOPE_MISMATCH',
      'The optional visual clip projection is incomplete.',
      2,
    );
  if (
    visualTwinCount > 0 &&
    visualClipMatches.some((matches, index) => {
      const candidate = matches[0];
      const timelineClip = index === 0 ? outgoing : incoming;
      return (
        matches.length !== 1 ||
        candidate?.composition.id !== compositionId ||
        candidate?.track.id !== operation.trackId ||
        candidate?.clip.kind !== 'video' ||
        candidate.clip.assetId !== timelineClip.assetId ||
        candidate.clip.startUs !== timelineClip.startUs ||
        candidate.clip.durationUs !== timelineClip.durationUs ||
        candidate.clip.sourceInUs !== timelineClip.sourceInUs ||
        normalizePlaybackRate(candidate.clip.playbackRate) !==
          normalizePlaybackRate(timelineClip.playbackRate) ||
        (candidate.clip.reversed === true) !== (timelineClip.reversed === true)
      );
    })
  )
    throw new CommandFailure(
      'EDIT_TRANSITION_SCOPE_MISMATCH',
      'The optional visual clip projection disagrees with the native timeline pair.',
      2,
    );

  if (visualTwinCount > 0 && visualTrack !== undefined && !adjacent(visualTrack.clips))
    fail(
      'EDIT_TRANSITION_JUNCTION_INVALID',
      'The saved visual mirror does not contain the same consecutive junction.',
    );

  const clipObjectMap = stringRecord(visual.pluginData['joy.clipObjects']);
  const clipMediaKinds = stringRecord(visual.pluginData['joy.clipMediaKinds']);
  const companionIds = new Set<string>();
  const controllerOwnership = pair.map((clipId, index) => {
    const clip = index === 0 ? outgoing : incoming;
    const objectId = clipObjectMap[clipId];
    if (objectId === undefined) return { owned: false };
    const object = visual.visualObjects[objectId];
    const primary = persistedItems.filter((item) => item.id === clipId);
    const companionId = `${clipId}:object:${objectId}`;
    const companions = persistedItems.filter((item) => item.id === companionId);
    const exactPlacement = (item: (typeof persistedItems)[number]) =>
      item.compositionId === compositionId &&
      item.trackId === operation.trackId &&
      item.startUs === clip.startUs &&
      item.durationUs === clip.durationUs;
    const exactCompanion =
      companions.length === 1 &&
      object !== undefined &&
      exactPlacement(companions[0]!) &&
      companions[0]!.elementKind === (object.kind === 'image' ? 'image' : 'controller') &&
      (companions[0]!.source.kind === 'object' ||
        (object.kind === 'null' && companions[0]!.source.kind === 'controller')) &&
      companions[0]!.source.id === objectId &&
      companions[0]!.sourceInUs === undefined;
    const owned =
      object !== undefined &&
      object.id === objectId &&
      object.assetId === clip.assetId &&
      (assets[index]!.kind === 'image'
        ? object.kind === 'image' || object.kind === 'null'
        : object.kind === 'null') &&
      Object.entries(clipObjectMap).every(
        ([ownerClipId, ownerObjectId]) => ownerClipId === clipId || ownerObjectId !== objectId,
      ) &&
      (companions.length === 0 || exactCompanion) &&
      persistedItems.every(
        (item) =>
          !(
            (item.source.kind === 'object' || item.source.kind === 'controller') &&
            item.source.id === objectId
          ) ||
          (primary.length === 1 &&
            item === primary[0] &&
            exactPlacement(item) &&
            item.source.kind === 'object' &&
            item.elementKind === object.kind) ||
          (exactCompanion && item === companions[0]),
      );
    if (!owned)
      fail(
        'EDIT_TRANSITION_SCOPE_MISMATCH',
        'The mapped controller is not exclusively owned by this exact saved clip and companion.',
      );
    if (exactCompanion) companionIds.add(companionId);
    return { owned };
  });
  const canonicalMatches = pair.map((clipId, index) => {
    const timelineClip = index === 0 ? outgoing : incoming;
    const asset = assets[index]!;
    const matches = persistedItems.filter((item) => item.id === clipId);
    const item = matches[0];
    const objectId = clipObjectMap[clipId];
    const object = objectId === undefined ? undefined : visual.visualObjects[objectId];
    const ownership = controllerOwnership[index]!;
    const ownsController = ownership.owned && objectId === `media-controller-${clipId}`;
    const sourceMatches =
      asset.kind === 'image'
        ? (item?.elementKind === 'image' &&
            item.source.kind === 'asset' &&
            item.source.id === timelineClip.assetId) ||
          (item?.elementKind === 'image' &&
            item.source.kind === 'object' &&
            item.source.id === objectId &&
            object?.kind === 'image' &&
            ownership.owned) ||
          (item?.elementKind === 'video' &&
            item.source.kind === 'asset' &&
            item.source.id === timelineClip.assetId &&
            clipMediaKinds[clipId] === 'image' &&
            ownsController &&
            object?.kind === 'image')
        : item?.elementKind === 'video' &&
          item.source.kind === 'asset' &&
          item.source.id === timelineClip.assetId &&
          (clipMediaKinds[clipId] === undefined ||
            (clipMediaKinds[clipId] === 'video' && ownsController && object?.kind === 'null'));
    return (
      matches.length === 1 &&
      item?.compositionId === compositionId &&
      item.trackId === operation.trackId &&
      item.startUs === timelineClip.startUs &&
      item.durationUs === timelineClip.durationUs &&
      (item.sourceInUs === timelineClip.sourceInUs ||
        (asset.kind === 'image' && item.sourceInUs === undefined)) &&
      (clipMediaKinds[clipId] === undefined || clipMediaKinds[clipId] === asset.kind) &&
      sourceMatches
    );
  });
  if (canonicalMatches.some((matches) => !matches))
    throw new CommandFailure(
      'EDIT_TRANSITION_SCOPE_MISMATCH',
      'The canonical timeline bindings do not identify this exact visible root-track pair.',
      2,
    );

  // Guard the actual shared renderer window, not a symmetric interval after the cut.
  // All three persisted projections must identify only this pair during the transition.
  const dissolveWindowStartUs = Math.max(0, incoming.startUs - operation.durationUs);
  const dissolveWindowEndUs = incoming.startUs;
  const overlapsDissolveWindow = (startUs: number, durationUs: number) =>
    startUs < dissolveWindowEndUs && startUs + durationUs > dissolveWindowStartUs;
  const thirdClipIds = new Set(pair);
  if (
    timelineTrack.clips.some(
      (clip) => !thirdClipIds.has(clip.id) && overlapsDissolveWindow(clip.startUs, clip.durationUs),
    ) ||
    visualTrack?.clips.some(
      (clip) => !thirdClipIds.has(clip.id) && overlapsDissolveWindow(clip.startUs, clip.durationUs),
    ) ||
    persistedItems.some(
      (item) =>
        item.compositionId === compositionId &&
        item.trackId === operation.trackId &&
        !thirdClipIds.has(item.id) &&
        !companionIds.has(item.id) &&
        overlapsDissolveWindow(item.startUs, item.durationUs),
    )
  )
    throw new CommandFailure(
      'EDIT_TRANSITION_JUNCTION_INVALID',
      'Another item overlaps the selected transition window on this visual track.',
      2,
    );

  if (editing) {
    for (const clipId of pair) {
      const objectId = clipObjectMap[clipId];
      if (objectId === undefined) continue;
      try {
        assertVisualObjectOwnerLocks(head.bundle, objectId);
      } catch (error) {
        if (error instanceof VisualObjectOwnerLockError)
          fail(
            error.code === 'locked' ? 'EDIT_TRACK_LOCKED' : 'EDIT_TRANSITION_SCOPE_MISMATCH',
            error.message,
          );
        throw error;
      }
    }
  }
  return {
    outgoing,
    incoming,
    range: transitionLocalTimeRange(incoming.startUs, operation.durationUs),
  };
}

function resolveSavedTransition(head: ProjectHead, transitionId: string, editing = true) {
  const operation = { transitionId };
  const timeline = head.bundle.timeline;
  const visual = head.bundle.visual;
  const compositionId = timeline.rootCompositionId;
  const timelineComposition = timeline.compositions[compositionId];
  const visualComposition = visual.compositions[compositionId];
  const transitions = visual.transitions ?? [];
  const matches = transitions.filter((transition) => transition.id === operation.transitionId);
  if (
    timeline.schemaVersion !== 0 ||
    visual.rootCompositionId !== compositionId ||
    timelineComposition === undefined ||
    visualComposition === undefined ||
    timelineComposition.id !== compositionId ||
    visualComposition.id !== compositionId ||
    validateSpikeProject(timeline).length > 0 ||
    matches.length !== 1
  )
    throw new CommandFailure(
      'EDIT_TRANSITION_SCOPE_MISMATCH',
      matches.length === 0
        ? `Transition "${operation.transitionId}" does not exist.`
        : 'The saved transition target or project roots are ambiguous.',
      2,
    );

  const transition = matches[0]!;
  if (
    !identifier(transition.id) ||
    !identifier(transition.trackId) ||
    !identifier(transition.leftClipId) ||
    !identifier(transition.rightClipId)
  )
    throw new CommandFailure(
      'EDIT_TRANSITION_SCOPE_MISMATCH',
      'The saved transition contains an unaddressable target reference.',
      2,
    );
  if (getTransitionShader(transition.type) === undefined)
    throw new CommandFailure(
      'EDIT_TRANSITION_BACKEND_UNSUPPORTED',
      `Transition "${operation.transitionId}" uses an unsupported saved backend.`,
      2,
    );
  const timelineTrackMatches = timelineComposition.tracks.filter(
    (track) => track.id === transition.trackId,
  );
  const visualTrackMatches = visualComposition.tracks.filter(
    (track) => track.id === transition.trackId,
  );
  const deckRows = (visual.timelineTrackDeck?.rows ?? []).filter(
    (row) => row.compositionId === compositionId && row.trackId === transition.trackId,
  );
  const timelineTrack = timelineTrackMatches[0];
  const visualTrack = visualTrackMatches[0];
  const deckRow = deckRows[0];
  if (
    timelineTrackMatches.length !== 1 ||
    visualTrackMatches.length > 1 ||
    deckRows.length > 1 ||
    timelineTrack?.kind !== 'video' ||
    (timelineTrack.family ?? 'visual') !== 'visual'
  )
    throw new CommandFailure(
      'EDIT_TRANSITION_SCOPE_MISMATCH',
      'The saved transition must belong to one root visual track.',
      2,
    );
  if (
    editing &&
    (timelineTrack.locked === true || visualTrack?.locked === true || deckRow?.locked === true)
  )
    throw new CommandFailure(
      'EDIT_TRACK_LOCKED',
      'Unlock the saved visual track before removing its transition.',
      2,
    );
  if (
    editing &&
    (timelineTrack.enabled === false ||
      visualTrack?.enabled === false ||
      deckRow?.enabled === false)
  )
    throw new CommandFailure(
      'EDIT_TRACK_DISABLED',
      'Enable the saved visual track before removing its transition.',
      2,
    );
  if (
    (visualTrack !== undefined &&
      (visualTrack.kind !== 'video' ||
        (visualTrack.family ?? 'visual') !== 'visual' ||
        visualTrack.enabled !== timelineTrack.enabled ||
        visualTrack.order !== timelineTrack.order)) ||
    (deckRow !== undefined &&
      (deckRow.family !== 'visual' ||
        deckRow.enabled !== timelineTrack.enabled ||
        deckRow.order !== timelineTrack.order))
  )
    throw new CommandFailure(
      'EDIT_TRANSITION_SCOPE_MISMATCH',
      'The saved transition must belong to one editable root visual track.',
      2,
    );

  const pair = [transition.leftClipId, transition.rightClipId] as const;
  const clipMatches = pair.map((clipId) =>
    timelineTrack.clips.filter((clip) => clip.id === clipId),
  );
  const leftClip = clipMatches[0]?.[0];
  const rightClip = clipMatches[1]?.[0];
  if (
    leftClip === undefined ||
    rightClip === undefined ||
    clipMatches[0]?.length !== 1 ||
    clipMatches[1]?.length !== 1 ||
    leftClip.kind !== 'video' ||
    rightClip.kind !== 'video' ||
    rightClip.startUs <= leftClip.startUs ||
    rightClip.startUs - (leftClip.startUs + leftClip.durationUs) > 1_000 ||
    !positive(transition.durationUs)
  )
    throw new CommandFailure(
      'EDIT_TRANSITION_SCOPE_MISMATCH',
      'The saved transition no longer identifies one valid adjacent visual junction.',
      2,
    );

  const leftVisualMatches =
    visualTrack?.clips.filter((clip) => clip.id === transition.leftClipId) ?? [];
  const rightVisualMatches =
    visualTrack?.clips.filter((clip) => clip.id === transition.rightClipId) ?? [];
  const hasVisualMirror = leftVisualMatches.length > 0 || rightVisualMatches.length > 0;
  const visualLeft = leftVisualMatches[0];
  const visualRight = rightVisualMatches[0];
  if (
    !validClipTiming(leftClip) ||
    !validClipTiming(rightClip) ||
    (hasVisualMirror &&
      (leftVisualMatches.length !== 1 ||
        rightVisualMatches.length !== 1 ||
        visualLeft?.kind !== 'video' ||
        visualRight?.kind !== 'video' ||
        visualLeft.startUs !== leftClip.startUs ||
        visualLeft.durationUs !== leftClip.durationUs ||
        visualRight.startUs !== rightClip.startUs ||
        visualRight.durationUs !== rightClip.durationUs ||
        !validClipTiming(visualLeft) ||
        !validClipTiming(visualRight)))
  )
    throw new CommandFailure(
      'EDIT_TRANSITION_SCOPE_MISMATCH',
      'The saved transition projections do not identify one matching in-bounds junction.',
      2,
    );

  if (
    pair.some(
      (clipId) =>
        Object.values(timeline.compositions).flatMap((composition) =>
          composition.tracks.flatMap((track) => track.clips.filter((clip) => clip.id === clipId)),
        ).length !== 1,
    )
  )
    fail(
      'EDIT_TRANSITION_SCOPE_MISMATCH',
      'The saved transition clip IDs are ambiguous across compositions or tracks.',
    );
  if (editing) {
    const map = stringRecord(visual.pluginData['joy.clipObjects']);
    for (const clipId of pair) {
      const objectId = map[clipId];
      if (objectId === undefined) continue;
      try {
        assertVisualObjectOwnerLocks(head.bundle, objectId);
      } catch (error) {
        if (error instanceof VisualObjectOwnerLockError)
          fail(
            error.code === 'locked' ? 'EDIT_TRACK_LOCKED' : 'EDIT_TRANSITION_SCOPE_MISMATCH',
            error.message,
          );
        throw error;
      }
    }
  }
  return {
    transition,
    leftClip,
    rightClip,
    range: transitionLocalTimeRange(rightClip.startUs, transition.durationUs),
  };
}
function validClipTiming(clip: { readonly startUs: number; readonly durationUs: number }): boolean {
  return (
    nonnegative(clip.startUs) &&
    positive(clip.durationUs) &&
    Number.isSafeInteger(clip.startUs + clip.durationUs)
  );
}

function bindingFor(transitionId: string, propertyId: string): PropertyBindingV2 {
  return {
    ownerKind: 'transition',
    ownerId: transitionId,
    propertyId,
    timeDomain: 'transition-local',
  };
}
function scalarControl(type: string, propertyId: string): void {
  const descriptor = listTransitionUniformDescriptors(type).find(
    (entry) => entry.propertyId === propertyId,
  );
  if (descriptor?.animatable !== true || descriptor.type !== 'float')
    fail(
      'EDIT_TRANSITION_PARAMETER_UNSUPPORTED',
      'Choose one declared Desktop-editable float uniform from catalog show transitions.',
    );
}
function animationFor(project: JoyProjectV1, binding: PropertyBindingV2) {
  const normalized = normalizePropertyAnimations(project.propertyAnimations);
  if (normalized.diagnostics.length > 0)
    fail('EDIT_TRANSITION_ANIMATION_INVALID', normalized.diagnostics[0]!.message);
  const id = canonicalBindingKey(binding);
  const owners = Object.entries(project.propertyAnimations ?? {}).filter(
    ([, animation]) =>
      animation.binding.ownerKind === 'transition' &&
      animation.binding.ownerId === binding.ownerId &&
      animation.binding.propertyId === binding.propertyId,
  );
  if (
    owners.some(
      ([key, animation]) => key !== id || animation.binding.timeDomain !== 'transition-local',
    ) ||
    owners.length > 1
  )
    fail(
      'EDIT_TRANSITION_ANIMATION_AMBIGUOUS',
      'The transition channel has a noncanonical or conflicting saved owner/time domain.',
    );
  const value = normalized.animations[id]?.value;
  if (value !== undefined && value.kind !== 'scalar')
    fail(
      'EDIT_TRANSITION_ANIMATION_INVALID',
      'A Desktop transition float control requires a scalar channel.',
    );
  return value;
}
function renderedTarget(head: ProjectHead, transitionId: string, editing: boolean) {
  const target = resolveSavedTransition(head, transitionId, editing);
  const transition = target.transition;
  if (
    (head.bundle.visual.transitions ?? []).filter(
      (candidate) =>
        candidate.trackId === transition.trackId &&
        candidate.leftClipId === transition.leftClipId &&
        candidate.rightClipId === transition.rightClipId,
    ).length !== 1
  )
    fail('EDIT_TRANSITION_SCOPE_MISMATCH', 'More than one saved transition owns this junction.');
  resolveTransitionPair(
    head,
    {
      kind: 'transition.addAtJunction',
      compositionId: head.bundle.timeline.rootCompositionId,
      trackId: transition.trackId,
      outgoingClipId: transition.leftClipId,
      incomingClipId: transition.rightClipId,
      transitionId: preset(transition.type),
      durationUs: transition.durationUs,
    },
    editing,
  );
  return target;
}
function checkedBundle(head: ProjectHead, visual: JoyProjectV1): ProjectDocumentBundle {
  const diagnostics = validateJoyProjectV1(visual);
  if (diagnostics.length > 0) fail('EDIT_TRANSITION_DOCUMENT_INVALID', diagnostics[0]!.message);
  return { ...head.bundle, visual };
}
export function compileTransitionEdit(
  head: ProjectHead,
  operation: TransitionEditOperation,
  planId: string,
): ProjectDocumentBundle {
  if (readTransitionOperation(operation) === undefined)
    fail('EDIT_TRANSITION_ARGUMENT_INVALID', 'The transition operation is malformed.');
  const visual = head.bundle.visual;
  const transitions = visual.transitions ?? [];
  if (operation.kind === 'transition.addAtJunction') {
    resolveTransitionPair(head, operation);
    if (
      transitions.some(
        (transition) =>
          transition.trackId === operation.trackId &&
          transition.leftClipId === operation.outgoingClipId &&
          transition.rightClipId === operation.incomingClipId,
      )
    )
      fail(
        'EDIT_TRANSITION_EXISTS',
        'A saved transition already owns this junction; use transition.setPreset.',
      );
    const id = 'transition-' + planId + '-0';
    if (transitions.some((transition) => transition.id === id))
      fail('EDIT_TRANSITION_SCOPE_MISMATCH', 'The prepared transition ID already exists.');
    const defaults = numericDefaults(operation.transitionId);
    const addition: TransitionV1 = {
      id,
      trackId: operation.trackId,
      leftClipId: operation.outgoingClipId,
      rightClipId: operation.incomingClipId,
      type: operation.transitionId,
      durationUs: operation.durationUs,
      ...(Object.keys(defaults).length === 0 ? {} : { params: defaults }),
    };
    return checkedBundle(head, { ...visual, transitions: [...transitions, addition] });
  }
  if (operation.kind === 'transition.remove') {
    renderedTarget(head, operation.transitionId, true);
    return checkedBundle(head, {
      ...visual,
      transitions: transitions.filter((transition) => transition.id !== operation.transitionId),
      ...(visual.propertyAnimations === undefined
        ? {}
        : {
            propertyAnimations: Object.fromEntries(
              Object.entries(visual.propertyAnimations).filter(
                ([, animation]) =>
                  animation.binding.ownerKind !== 'transition' ||
                  animation.binding.ownerId !== operation.transitionId,
              ),
            ),
          }),
    });
  }
  const target = renderedTarget(head, operation.transitionId, true);
  const current = target.transition;
  const replace = (next: TransitionV1) =>
    checkedBundle(head, {
      ...visual,
      transitions: transitions.map((transition) =>
        transition.id === current.id ? next : transition,
      ),
    });
  if (operation.kind === 'transition.setPreset') {
    // Same as the Desktop card: reset static defaults, retain the exact identity and saved animations.
    return replace({
      ...current,
      type: operation.presetId,
      params: numericDefaults(operation.presetId),
    });
  }
  const propertyId =
    operation.kind === 'transition.setParam' ? operation.paramKey : operation.propertyId;
  scalarControl(current.type, propertyId);
  const binding = bindingFor(current.id, propertyId);
  const prior = animationFor(visual, binding);
  if (operation.kind === 'transition.setParam') {
    if (prior !== undefined)
      fail(
        'EDIT_TRANSITION_PARAMETER_ANIMATED',
        'This parameter is animated; use transition.setKeyframe with an explicit local time.',
      );
    return replace({
      ...current,
      params: { ...(current.params ?? {}), [propertyId]: operation.value },
    });
  }
  if (operation.kind === 'transition.setKeyframe' && operation.timeUs > target.range.durationUs)
    fail(
      'EDIT_TRANSITION_KEYFRAME_TIME_INVALID',
      'New keys must be inside the transition-local duration.',
    );
  if (
    operation.kind === 'transition.removeKeyframe' &&
    !prior?.curve.keyframes.some((key) => key.timeUs === operation.timeUs)
  )
    fail(
      'EDIT_TRANSITION_KEYFRAME_NOT_FOUND',
      'No key exists at that exact saved transition-local time.',
    );
  try {
    const keyframe = {
      timeUs: operation.timeUs,
      value: operation.kind === 'transition.setKeyframe' ? operation.value : 0,
      interpolation: 'linear' as const,
    };
    const result = applyPropertyAnimationCommand(
      visual,
      operation.kind === 'transition.removeKeyframe'
        ? { type: 'propertyAnimation.removeKey', payload: { binding, timeUs: operation.timeUs } }
        : prior === undefined
          ? {
              type: 'propertyAnimation.replace',
              payload: { binding, value: { kind: 'scalar', curve: { keyframes: [keyframe] } } },
            }
          : {
              type: 'propertyAnimation.setKey',
              payload: { binding, key: { kind: 'scalar', keyframe } },
            },
    );
    // The shared command validates the channel; copy only its result so unrelated saved bytes stay exact.
    const id = canonicalBindingKey(binding);
    const animations = { ...(visual.propertyAnimations ?? {}) };
    const updated = result.project.propertyAnimations?.[id];
    if (updated === undefined) delete animations[id];
    else animations[id] = updated;
    const next = { ...visual };
    if (Object.keys(animations).length === 0) delete next.propertyAnimations;
    else next.propertyAnimations = animations;
    return checkedBundle(head, next);
  } catch (error) {
    if (error instanceof CommandFailure) throw error;
    return fail(
      'EDIT_TRANSITION_ANIMATION_INVALID',
      'The saved transition animation could not be changed: ' +
        (error instanceof Error ? error.message : 'invalid animation'),
    );
  }
}
export interface TransitionKeyframeList {
  readonly version: 1;
  readonly kind: 'transition-keyframe-list';
  readonly projectId: string;
  readonly baseRevision: string;
  readonly transitionId: string;
  readonly presetId: string;
  readonly binding: PropertyBindingV2;
  readonly range: ReturnType<typeof transitionLocalTimeRange>;
  readonly staticValue: TransitionParamValue | undefined;
  readonly value: Extract<AnimationValueV2, { kind: 'scalar' }> | null;
  readonly keyTimesUs: readonly number[];
}
export function readTransitionKeyframes(
  head: ProjectHead,
  transitionId: string,
  propertyId: string,
): TransitionKeyframeList {
  const { transition, range } = renderedTarget(head, transitionId, false);
  scalarControl(transition.type, propertyId);
  const binding = bindingFor(transition.id, propertyId);
  const value = animationFor(head.bundle.visual, binding);
  return {
    version: 1,
    kind: 'transition-keyframe-list',
    projectId: head.projectId,
    baseRevision: head.revision,
    transitionId,
    presetId: resolveTransitionShaderId(transition.type),
    binding,
    range,
    staticValue: mergeTransitionParams(transition.type, transition.params)[propertyId],
    value: value ?? null,
    keyTimesUs: value?.curve.keyframes.map((key) => key.timeUs) ?? [],
  };
}
export function transitionEditEligibility(
  head: ProjectHead,
  transition: TransitionV1,
  matches: number,
) {
  if (matches !== 1) return { state: 'blocked' as const, reason: 'ambiguous-target' as const };
  if (getTransitionShader(transition.type) === undefined)
    return { state: 'blocked' as const, reason: 'unsupported-backend' as const };
  try {
    renderedTarget(head, transition.id, true);
    return { state: 'eligible' as const };
  } catch (error) {
    if (error instanceof CommandFailure) {
      if (error.code === 'EDIT_TRACK_LOCKED')
        return { state: 'blocked' as const, reason: 'locked' as const };
      if (error.code === 'EDIT_TRACK_DISABLED')
        return { state: 'blocked' as const, reason: 'disabled' as const };
    }
    return { state: 'blocked' as const, reason: 'scope-mismatch' as const };
  }
}
export function savedTransitionCatalogData(transition: TransitionV1) {
  const entry = getTransitionShader(transition.type);
  if (entry === undefined) return { type: 'unknown', backendSupported: false };
  const merged = mergeTransitionParams(transition.type, transition.params);
  const controls = listTransitionUniformDescriptors(entry.id).filter(
    (item) => item.animatable && item.type === 'float',
  );
  return {
    type: transition.type,
    canonicalType: entry.id,
    backendSupported: true,
    params: Object.fromEntries(
      controls.flatMap((control) =>
        finite(merged[control.propertyId])
          ? [[control.propertyId, merged[control.propertyId]]]
          : [],
      ),
    ),
    editableParameters: controls.map((control) => control.propertyId),
    keyframeTimeDomain: 'transition-local' as const,
  };
}
