import { applyTransaction } from '@joy-media/commands';
import type { ProjectDocumentBundle } from '@joy-media/project-persistence';
import type { ProjectHead } from '@joy-media/project-persistence/desktop';
import {
  normalizeUniversalTimeline,
  validateJoyProjectV1,
  type Clip,
  type JoyProjectV1,
} from '@joy-media/project-schema';
import {
  assertVisualObjectOwnerLocks,
  VisualObjectOwnerLockError,
} from '@joy-media/property-system';
import { CommandFailure } from '../utils/project-loader.js';

export interface ObjectAppearanceTarget {
  readonly objectId: string;
  readonly compositionId?: string;
}

interface AppearanceOptions {
  readonly readOnly?: boolean;
}
interface Owner {
  readonly id: string;
  readonly compositionId: string;
  readonly trackId: string;
  readonly startUs: number;
  readonly durationUs: number;
}
interface ClipOwner extends Owner {
  readonly clip: Clip;
}

export type AdjustmentLayerOperation =
  | {
      readonly kind: 'adjustment.addLayer';
      readonly targetClipId: string;
      readonly trackId: string;
      readonly compositionId?: string;
    }
  | {
      readonly kind: 'adjustment.setTarget';
      readonly objectId: string;
      readonly targetClipId: string;
      readonly trackId: string;
      readonly compositionId?: string;
    };

const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/u;
const CLIP_OBJECTS = 'joy.clipObjects';
const ELEMENT_KINDS = 'joy.timelineElementKinds';
const LAYER_TARGETS = 'joy.effectLayerTargets';
const AUDIO_TOKEN = /(?:^|[^a-z0-9])(voice|audio|vo|sfx|music|aiff|wav|mp3|m4a)(?:$|[^a-z0-9])/i;
const TREATMENT_KINDS = new Set(['effect', 'filter', 'adjust']);

function fail(code: string, message: string): never {
  throw new CommandFailure(code, message, 2);
}
function scope(message: string): never {
  return fail('EDIT_APPEARANCE_SCOPE_MISMATCH', message);
}
function record(value: unknown, label: string): Readonly<Record<string, unknown>> {
  if (value === undefined) return {};
  if (value === null || typeof value !== 'object' || Array.isArray(value))
    scope(`${label} metadata is malformed.`);
  return value as Readonly<Record<string, unknown>>;
}
function metadata(visual: JoyProjectV1, key: string): Readonly<Record<string, unknown>> {
  return record(visual.pluginData[key], key);
}
function validId(value: unknown): value is string {
  return typeof value === 'string' && ID.test(value);
}
function range(owner: Owner): void {
  if (
    !Number.isSafeInteger(owner.startUs) ||
    owner.startUs < 0 ||
    !Number.isSafeInteger(owner.durationUs) ||
    owner.durationUs <= 0 ||
    !Number.isSafeInteger(owner.startUs + owner.durationUs)
  )
    scope('The appearance owner has an invalid saved time range.');
}
function sameOwner(a: Owner, b: Owner): boolean {
  return (
    a.id === b.id &&
    a.compositionId === b.compositionId &&
    a.trackId === b.trackId &&
    a.startUs === b.startUs &&
    a.durationUs === b.durationUs
  );
}
function composition(head: ProjectHead, id: string): JoyProjectV1['compositions'][string] {
  const visual = head.bundle.visual.compositions[id];
  const timeline = head.bundle.timeline.compositions[id];
  if (
    visual === undefined ||
    visual.id !== id ||
    !Number.isSafeInteger(visual.durationUs) ||
    visual.durationUs <= 0 ||
    (timeline !== undefined &&
      (timeline.id !== id ||
        !Number.isSafeInteger(timeline.durationUs) ||
        timeline.durationUs <= 0))
  )
    scope('The saved appearance composition is unavailable or malformed.');
  return visual;
}

/** Output Color is a whole-program grade, independent of individual track locks. */
export function assertOutputAppearanceTarget(
  head: ProjectHead,
  _options: AppearanceOptions = {},
): void {
  const { timeline, visual } = head.bundle;
  if (
    head.projectId !== timeline.id ||
    head.projectId !== visual.id ||
    timeline.rootCompositionId !== visual.rootCompositionId ||
    timeline.compositions[timeline.rootCompositionId] === undefined
  )
    scope('The saved timeline and visual program roots do not match.');
  composition(head, visual.rootCompositionId);
}

/** Match Desktop's enabled, flattened program spans; wrappers and controllers do not pad it. */
export function appearanceOutputEndUs(head: ProjectHead): number {
  assertOutputAppearanceTarget(head);
  const { timeline, visual } = head.bundle;
  const root = timeline.compositions[timeline.rootCompositionId]!;
  type TimelineComposition = typeof root;
  const effectiveDurationUs = (current: TimelineComposition): number => {
    let endUs = Math.max(1, current.durationUs);
    for (const track of current.tracks)
      for (const clip of track.clips) endUs = Math.max(endUs, clip.startUs + clip.durationUs);
    if (!Number.isSafeInteger(endUs))
      scope('The appearance program has an invalid saved time range.');
    return endUs;
  };
  let endUs = 0;
  const visit = (
    current: TimelineComposition,
    baseUs: number,
    visibleStartUs: number,
    visibleEndUs: number,
    visiting: ReadonlySet<string>,
  ): void => {
    const creative = new Map(
      (visual.compositions[current.id]?.tracks ?? []).map((track) => [track.id, track]),
    );
    const deck = new Map(
      (visual.timelineTrackDeck?.rows ?? [])
        .filter((row) => row.compositionId === current.id)
        .map((row) => [row.trackId, row]),
    );
    for (const track of current.tracks) {
      // This is the same enabled precedence used by Desktop timelinePlaybackTracks.
      // Muting and solo affect presentation, but do not shorten its export duration.
      if (!(
        track.enabled !== false &&
        (deck.get(track.id)?.enabled ?? track.enabled ?? creative.get(track.id)?.enabled ?? true)
      ))
        continue;
      for (const clip of track.clips) {
        const owner = {
          id: clip.id,
          compositionId: current.id,
          trackId: track.id,
          startUs: clip.startUs,
          durationUs: clip.durationUs,
          clip,
        };
        range(owner);
        const absoluteStartUs = baseUs + clip.startUs;
        const absoluteEndUs = absoluteStartUs + clip.durationUs;
        if (!Number.isSafeInteger(absoluteStartUs) || !Number.isSafeInteger(absoluteEndUs))
          scope('The appearance program has an invalid saved time range.');
        const startUs = Math.max(absoluteStartUs, visibleStartUs);
        const clipEndUs = Math.min(absoluteEndUs, visibleEndUs);
        if (clipEndUs <= startUs) continue;
        if (clip.kind === 'composition') {
          const child = timeline.compositions[clip.compositionId];
          if (child === undefined || visiting.has(clip.compositionId)) continue;
          const childBaseUs = absoluteStartUs - clip.childOffsetUs;
          if (!Number.isSafeInteger(childBaseUs))
            scope('The appearance program has an invalid saved time range.');
          visit(
            child,
            childBaseUs,
            startUs,
            Math.min(clipEndUs, childBaseUs + effectiveDurationUs(child)),
            new Set([...visiting, clip.compositionId]),
          );
          continue;
        }
        const kind = semanticKind(head, owner);
        const assetKind = visual.assets[clip.assetId]?.kind;
        const control = ['text', 'caption', 'motion', 'effect', 'filter', 'adjust'].includes(kind);
        const visualContent =
          !control &&
          kind !== 'html-scene' &&
          kind !== 'audio' &&
          (assetKind === undefined || assetKind === 'video' || assetKind === 'image');
        if (
          visualContent ||
          kind === 'text' ||
          kind === 'html-scene' ||
          kind === 'audio' ||
          assetKind === 'audio'
        )
          endUs = Math.max(endUs, clipEndUs);
      }
    }
  };
  visit(root, 0, 0, effectiveDurationUs(root), new Set([root.id]));
  return endUs > 0 ? endUs : root.durationUs;
}

function assertTrack(head: ProjectHead, owner: Owner, readOnly: boolean): void {
  composition(head, owner.compositionId);
  const classic =
    head.bundle.timeline.compositions[owner.compositionId]?.tracks.filter(
      (t) => t.id === owner.trackId,
    ) ?? [];
  const creative =
    head.bundle.visual.compositions[owner.compositionId]?.tracks.filter(
      (t) => t.id === owner.trackId,
    ) ?? [];
  const deck =
    head.bundle.visual.timelineTrackDeck?.rows.filter(
      (r) => r.compositionId === owner.compositionId && r.trackId === owner.trackId,
    ) ?? [];
  if (
    classic.length > 1 ||
    creative.length > 1 ||
    deck.length > 1 ||
    classic.length + creative.length + deck.length === 0
  )
    scope('The appearance owner has an ambiguous or unavailable track.');
  if (
    [...classic, ...creative, ...deck].some((t) => t.family === 'audio') ||
    creative.some((t) => t.kind === 'audio' || t.kind === 'caption')
  )
    scope('Appearance edits require a visual owner.');
  if (!readOnly && [...classic, ...creative, ...deck].some((t) => t.locked === true))
    fail('EDIT_TRACK_LOCKED', 'Unlock every affected appearance owner before editing.');
}
function objectLocks(head: ProjectHead, objectId: string, readOnly: boolean): void {
  if (readOnly) return;
  try {
    assertVisualObjectOwnerLocks(head.bundle, objectId);
  } catch (error) {
    if (error instanceof VisualObjectOwnerLockError)
      fail(
        error.code === 'locked' ? 'EDIT_TRACK_LOCKED' : 'EDIT_APPEARANCE_TARGET_MISSING',
        error.message,
      );
    throw error;
  }
}
function clipOwner(head: ProjectHead, clipId: string): ClipOwner | undefined {
  const documents = [head.bundle.timeline, head.bundle.visual];
  const found: ClipOwner[] = [];
  for (const document of documents) {
    const refs: ClipOwner[] = [];
    for (const [compositionId, comp] of Object.entries(document.compositions))
      for (const track of comp.tracks)
        for (const clip of track.clips) {
          if (clip.id !== clipId) continue;
          if (comp.id !== compositionId)
            scope('A clip composition key does not match its saved ID.');
          refs.push({
            id: clip.id,
            compositionId,
            trackId: track.id,
            startUs: clip.startUs,
            durationUs: clip.durationUs,
            clip: clip as Clip,
          });
        }
    if (refs.length > 1) scope('The clip ID has multiple saved owners.');
    found.push(...refs);
  }
  const first = found[0];
  if (first === undefined) return undefined;
  if (
    found.some(
      (other) =>
        !sameOwner(first, other) ||
        first.clip.kind !== other.clip.kind ||
        (first.clip.kind === 'video' &&
          other.clip.kind === 'video' &&
          first.clip.assetId !== other.clip.assetId),
    )
  )
    scope('The timeline and visual clip ownership disagree.');
  range(first);
  return first;
}
function semanticKind(head: ProjectHead, owner: ClipOwner): string {
  const explicit = metadata(head.bundle.visual, ELEMENT_KINDS)[owner.id];
  if (explicit !== undefined) {
    if (
      typeof explicit !== 'string' ||
      ![
        'video',
        'text',
        'caption',
        'motion',
        'effect',
        'filter',
        'adjust',
        'overlay',
        'scene3d',
        'html-scene',
        'audio',
        'image',
      ].includes(explicit)
    )
      scope('The target clip has invalid element-kind metadata.');
    // Native still placement stores image while the Desktop taxonomy calls it overlay/video.
    return explicit === 'image' ? 'overlay' : explicit;
  }
  const objectId = metadata(head.bundle.visual, CLIP_OBJECTS)[owner.id];
  if (
    typeof objectId === 'string' &&
    head.bundle.visual.visualObjects[objectId]?.kind === 'html-scene'
  )
    return 'html-scene';
  return owner.clip.kind === 'video' && AUDIO_TOKEN.test(`${owner.id}\0${owner.clip.assetId}`)
    ? 'audio'
    : 'video';
}
function checkPrimaryItem(head: ProjectHead, owner: ClipOwner, objectId?: string): void {
  const items =
    head.bundle.visual.universalTimeline?.items.filter((item) => item.id === owner.id) ?? [];
  if (items.length > 1) scope('The canonical timeline contains duplicate clip IDs.');
  const item = items[0];
  if (item === undefined) return;
  if (!sameOwner(owner, item))
    scope('The canonical clip timing or ownership disagrees with the timeline.');
  if (item.source.kind === 'asset') {
    if (owner.clip.kind !== 'video' || item.source.id !== owner.clip.assetId)
      scope('The canonical clip asset does not match its timeline source.');
  } else if (item.source.kind === 'object' || item.source.kind === 'controller') {
    if (objectId !== undefined && item.source.id !== objectId)
      scope('The canonical clip and saved object binding disagree.');
  } else scope('The appearance clip has a nonvisual canonical source.');
}

/** Resolve one durable owner, not an arbitrary first matching clip or object. */
export function resolveObjectAppearanceTarget(
  head: ProjectHead,
  target: ObjectAppearanceTarget,
  options: AppearanceOptions = {},
): {
  readonly objectId: string;
  readonly compositionId: string;
  readonly minTimeUs: number;
  readonly maxTimeUs: number;
} {
  assertOutputAppearanceTarget(head, options);
  const { visual } = head.bundle;
  if (
    !validId(target.objectId) ||
    (target.compositionId !== undefined && !validId(target.compositionId))
  )
    scope('Use exact saved object and composition IDs.');
  const object = Object.hasOwn(visual.visualObjects, target.objectId)
    ? visual.visualObjects[target.objectId]
    : undefined;
  if (object === undefined || object.id !== target.objectId)
    fail('EDIT_APPEARANCE_TARGET_MISSING', 'The saved appearance object is unavailable.');
  if (object.kind === 'camera')
    fail(
      'EDIT_APPEARANCE_TARGET_UNSUPPORTED',
      'Camera controllers do not render object appearance.',
    );
  objectLocks(head, object.id, options.readOnly === true);
  const bindings = metadata(visual, CLIP_OBJECTS);
  const owners = new Map<string, Owner>();
  const add = (owner: Owner) => {
    range(owner);
    assertTrack(head, owner, options.readOnly === true);
    const key = JSON.stringify([owner.compositionId, owner.trackId, owner.id]);
    const previous = owners.get(key);
    if (previous !== undefined && !sameOwner(previous, owner))
      scope('Repeated object ownership has conflicting timing.');
    owners.set(key, owner);
  };
  for (const [clipId, id] of Object.entries(bindings)) {
    if (id !== object.id) continue;
    const owner = clipOwner(head, clipId);
    if (owner === undefined || owner.clip.kind !== 'video')
      scope('The object has a dangling or nonvisual saved clip binding.');
    checkPrimaryItem(head, owner, object.id);
    add(owner);
  }
  const document = normalizeUniversalTimeline(visual).document;
  const relevant = document.items.filter(
    (item) =>
      (item.source.kind === 'object' || item.source.kind === 'controller') &&
      item.source.id === object.id,
  );
  for (const item of relevant) {
    if (document.items.filter((other) => other.id === item.id).length !== 1)
      scope('The canonical timeline contains duplicate object item IDs.');
    let id = item.id;
    const suffix = `:object:${object.id}`;
    if (id.endsWith(suffix)) {
      const baseId = id.slice(0, -suffix.length);
      if (bindings[baseId] === object.id) id = baseId;
    }
    const saved = clipOwner(head, id);
    const owner = { ...item, id };
    if (saved !== undefined && (!sameOwner(saved, owner) || saved.clip.kind !== 'video'))
      scope('The canonical object item conflicts with its saved clip.');
    if (bindings[id] !== undefined && bindings[id] !== object.id)
      scope('A different object owns the canonical item clip.');
    add(owner);
  }
  if (owners.size !== 1)
    scope(
      owners.size === 0
        ? 'The object has no canonical rendered timeline owner.'
        : 'The object is shared across multiple saved owners; choose a unique object.',
    );
  const owner = [...owners.values()][0]!;
  if (target.compositionId !== undefined && target.compositionId !== owner.compositionId)
    scope('The requested composition does not own this object.');
  const saved = clipOwner(head, owner.id);
  const semantic = saved === undefined ? undefined : semanticKind(head, saved);
  if (semantic === 'audio' || semantic === 'caption')
    fail(
      'EDIT_APPEARANCE_TARGET_UNSUPPORTED',
      'Audio and caption controllers are not visual appearance targets.',
    );
  if (object.kind === 'null') {
    if (bindings[owner.id] !== object.id)
      scope('A null appearance controller requires its exact saved clip-object renderer binding.');
    const media = object.assetId === undefined ? undefined : visual.assets[object.assetId];
    const treatment = semantic !== undefined && TREATMENT_KINDS.has(semantic);
    if (
      !treatment &&
      !(
        saved?.clip.kind === 'video' &&
        saved.clip.assetId === object.assetId &&
        (media?.kind === 'image' || media?.kind === 'video')
      )
    )
      fail(
        'EDIT_APPEARANCE_TARGET_UNSUPPORTED',
        'A null object must be a placed media or treatment controller.',
      );
    const parentClip = metadata(visual, LAYER_TARGETS)[object.id];
    if (treatment) {
      if (typeof parentClip !== 'string') scope('The treatment has no exact saved parent.');
      const parent = clipOwner(head, parentClip);
      if (
        parent === undefined ||
        parent.id === owner.id ||
        parent.compositionId !== owner.compositionId ||
        parent.clip.kind !== 'video' ||
        !['video', 'overlay', 'scene3d'].includes(semanticKind(head, parent))
      )
        scope('The treatment parent is unavailable or is not a rendered media owner.');
      assertTrack(head, parent, options.readOnly === true);
      const parentObject = bindings[parentClip];
      if (parentObject !== undefined && typeof parentObject !== 'string')
        scope('The treatment parent object binding is malformed.');
      checkPrimaryItem(head, parent, typeof parentObject === 'string' ? parentObject : undefined);
      if (typeof parentObject === 'string')
        objectLocks(head, parentObject, options.readOnly === true);
    }
  }
  return {
    objectId: object.id,
    compositionId: owner.compositionId,
    minTimeUs: owner.startUs,
    maxTimeUs: owner.startUs + owner.durationUs,
  };
}

export function readAdjustmentLayerOperation(value: unknown): AdjustmentLayerOperation | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const candidate = value as Record<string, unknown>;
  if (candidate.kind !== 'adjustment.addLayer' && candidate.kind !== 'adjustment.setTarget')
    return undefined;
  const allowed = [
    'kind',
    'targetClipId',
    'trackId',
    'compositionId',
    ...(candidate.kind === 'adjustment.setTarget' ? ['objectId'] : []),
  ];
  if (
    Object.keys(candidate).some((key) => !allowed.includes(key)) ||
    !validId(candidate.targetClipId) ||
    !validId(candidate.trackId) ||
    (candidate.compositionId !== undefined && !validId(candidate.compositionId)) ||
    (candidate.kind === 'adjustment.setTarget' && !validId(candidate.objectId))
  )
    return undefined;
  const common = {
    targetClipId: candidate.targetClipId,
    trackId: candidate.trackId,
    ...(candidate.compositionId === undefined
      ? {}
      : { compositionId: candidate.compositionId as string }),
  };
  return candidate.kind === 'adjustment.addLayer'
    ? { kind: candidate.kind, ...common }
    : { kind: candidate.kind, objectId: candidate.objectId as string, ...common };
}

function adjustmentParent(head: ProjectHead, operation: AdjustmentLayerOperation): ClipOwner {
  assertOutputAppearanceTarget(head);
  const owner = clipOwner(head, operation.targetClipId);
  const root = head.bundle.timeline.rootCompositionId;
  if (
    owner === undefined ||
    owner.compositionId !== root ||
    owner.trackId !== operation.trackId ||
    (operation.compositionId !== undefined && operation.compositionId !== root) ||
    owner.clip.kind !== 'video'
  )
    scope('Adjustment layers require one exact media clip in the main timeline.');
  if (
    !head.bundle.timeline.compositions[root]!.tracks.some(
      (track) => track.id === owner.trackId && track.clips.some((clip) => clip.id === owner.id),
    )
  )
    scope('The adjustment parent must exist in the main timeline.');
  if (!['video', 'overlay', 'scene3d'].includes(semanticKind(head, owner)))
    fail(
      'EDIT_ADJUSTMENT_TARGET_UNSUPPORTED',
      'Select a video or picture element for the adjustment parent.',
    );
  assertTrack(head, owner, false);
  const id = metadata(head.bundle.visual, CLIP_OBJECTS)[owner.id];
  if (id !== undefined && typeof id !== 'string') scope('The parent object binding is malformed.');
  checkPrimaryItem(head, owner, typeof id === 'string' ? id : undefined);
  if (typeof id === 'string') objectLocks(head, id, false);
  return owner;
}
function validateResult(visual: JoyProjectV1): void {
  const diagnostics = validateJoyProjectV1(visual);
  if (diagnostics.length > 0) fail('EDIT_ADJUSTMENT_DOCUMENT_INVALID', diagnostics[0]!.message);
}

/** Match Desktop's new-track, copied-timing, single-parent adjustment layer. */
export function compileAdjustmentLayer(
  head: ProjectHead,
  input: AdjustmentLayerOperation,
  planId: string,
): ProjectDocumentBundle {
  const operation = readAdjustmentLayerOperation(input);
  if (operation === undefined)
    fail('EDIT_ADJUSTMENT_OPERATION_INVALID', 'The adjustment operation fields are invalid.');
  const parent = adjustmentParent(head, operation);
  const { visual, timeline } = head.bundle;
  const targets = metadata(visual, LAYER_TARGETS);
  if (operation.kind === 'adjustment.setTarget') {
    // An existing old parent still owns its lock fence. A missing parent is
    // repairable by this explicit route after the replacement has been validated.
    const oldParentId = targets[operation.objectId];
    const oldParent = typeof oldParentId === 'string' ? clipOwner(head, oldParentId) : undefined;
    if (oldParent !== undefined) {
      assertTrack(head, oldParent, false);
      const oldObject = metadata(visual, CLIP_OBJECTS)[oldParent.id];
      if (typeof oldObject === 'string') objectLocks(head, oldObject, false);
    }
    const retargetHead = {
      ...head,
      bundle: {
        ...head.bundle,
        visual: {
          ...visual,
          pluginData: {
            ...visual.pluginData,
            [LAYER_TARGETS]: {
              ...targets,
              [operation.objectId]: parent.id,
            } as JoyProjectV1['pluginData'][string],
          },
        },
      },
    };
    const resolved = resolveObjectAppearanceTarget(retargetHead, {
      objectId: operation.objectId,
      compositionId: parent.compositionId,
    });
    const object = visual.visualObjects[resolved.objectId]!;
    const binding = Object.entries(metadata(visual, CLIP_OBJECTS)).filter(
      ([, id]) => id === object.id,
    );
    const owner = binding.length === 1 ? clipOwner(head, binding[0]![0]) : undefined;
    if (
      object.kind !== 'null' ||
      object.assetId !== 'joy-adjustment-layer' ||
      owner === undefined ||
      semanticKind(head, owner) !== 'adjust'
    )
      fail(
        'EDIT_ADJUSTMENT_LAYER_UNSUPPORTED',
        'Retarget one existing Desktop adjustment controller.',
      );
    const next: JoyProjectV1 = {
      ...visual,
      pluginData: {
        ...visual.pluginData,
        [LAYER_TARGETS]: {
          ...targets,
          [object.id]: parent.id,
        } as JoyProjectV1['pluginData'][string],
      },
    };
    validateResult(next);
    return { ...head.bundle, visual: next };
  }
  if (!validId(planId) || planId.length > 180)
    fail('EDIT_ADJUSTMENT_ID_INVALID', 'The adjustment plan ID cannot produce stable entity IDs.');
  const clipId = `adjust-${planId}`,
    objectId = `adjust-controller-${planId}`,
    trackId = `Adjust-${planId}`;
  const effectIds = ['brightness-contrast', 'hue-saturation', 'vibrance'].map(
    (suffix) => `${objectId}-${suffix}`,
  );
  const ids = new Set([clipId, objectId, trackId, ...effectIds]);
  const occupied = new Set<string>([
    ...Object.keys(visual.visualObjects),
    ...Object.keys(visual.assets),
    ...Object.keys(metadata(visual, CLIP_OBJECTS)),
    ...Object.keys(metadata(visual, ELEMENT_KINDS)),
    ...Object.keys(targets),
  ]);
  for (const document of [timeline, visual])
    for (const comp of Object.values(document.compositions))
      for (const track of comp.tracks) {
        occupied.add(track.id);
        for (const clip of track.clips) occupied.add(clip.id);
      }
  for (const item of normalizeUniversalTimeline(visual).document.items) {
    occupied.add(item.id);
    occupied.add(item.source.id);
  }
  for (const row of visual.timelineTrackDeck?.rows ?? []) occupied.add(row.trackId);
  for (const object of Object.values(visual.visualObjects))
    for (const effect of object.effects ?? []) occupied.add(effect.id);
  for (const animation of Object.values(visual.propertyAnimations ?? {}))
    occupied.add(animation.binding.ownerId);
  for (const value of Object.values(metadata(visual, CLIP_OBJECTS)))
    if (typeof value === 'string') occupied.add(value);
  if ([...ids].some((id) => occupied.has(id)))
    fail('EDIT_ADJUSTMENT_ID_COLLISION', 'A generated adjustment entity ID is already in use.');
  const root = composition(head, parent.compositionId);
  const timelineRoot = timeline.compositions[parent.compositionId]!;
  const order =
    Math.max(
      -1,
      ...timelineRoot.tracks.map((track) => track.order),
      ...root.tracks.map((track) => track.order),
      ...(visual.timelineTrackDeck?.rows
        .filter((row) => row.compositionId === parent.compositionId)
        .map((row) => row.order) ?? []),
    ) + 1;
  if (!Number.isSafeInteger(order)) scope('The new adjustment track order is invalid.');
  const clip = {
    id: clipId,
    kind: 'video' as const,
    assetId: 'joy-adjustment-layer',
    startUs: parent.startUs,
    durationUs: parent.durationUs,
    sourceInUs: 0,
  };
  const track = {
    id: trackId,
    kind: 'video' as const,
    family: 'visual' as const,
    name: 'Adjust',
    order,
    enabled: true,
    locked: false,
    clips: [clip],
  };
  const nextTimeline = applyTransaction(timeline, {
    label: 'Add Adjust layer',
    commands: [
      {
        type: 'timeline.addTrack',
        payload: { compositionId: parent.compositionId, track: { ...track, clips: [] } },
      },
      {
        type: 'timeline.insertClip',
        payload: { compositionId: parent.compositionId, trackId, clip },
      },
    ],
  }).project;
  const existingAsset = visual.assets['joy-adjustment-layer'];
  if (
    existingAsset !== undefined &&
    (existingAsset.id !== 'joy-adjustment-layer' || existingAsset.kind !== 'other')
  )
    scope('The built-in adjustment asset ID is occupied by unrelated media.');
  const canonical = normalizeUniversalTimeline(visual).document;
  const next: JoyProjectV1 = {
    ...visual,
    compositions: {
      ...visual.compositions,
      [root.id]: { ...root, tracks: [...root.tracks, track] },
    },
    assets: {
      ...visual.assets,
      'joy-adjustment-layer': existingAsset ?? {
        id: 'joy-adjustment-layer',
        kind: 'other',
        displayName: 'Adjust',
      },
    },
    visualObjects: {
      ...visual.visualObjects,
      [objectId]: {
        id: objectId,
        kind: 'null',
        assetId: 'joy-adjustment-layer',
        transform: {
          x: 0,
          y: 0,
          scaleX: 1,
          scaleY: 1,
          rotationDeg: 0,
          opacity: 1,
          crop: { left: 0, top: 0, right: 0, bottom: 0 },
        },
        effects: [
          {
            id: effectIds[0]!,
            effectId: 'brightness-contrast',
            enabled: true,
            params: { brightness: 0, contrast: 0 },
          },
          {
            id: effectIds[1]!,
            effectId: 'hue-saturation',
            enabled: true,
            params: { hue: 0, saturation: 0 },
          },
          { id: effectIds[2]!, effectId: 'vibrance', enabled: true, params: { amount: 0 } },
        ],
      },
    },
    pluginData: {
      ...visual.pluginData,
      [CLIP_OBJECTS]: {
        ...metadata(visual, CLIP_OBJECTS),
        [clipId]: objectId,
      } as JoyProjectV1['pluginData'][string],
      [ELEMENT_KINDS]: {
        ...metadata(visual, ELEMENT_KINDS),
        [clipId]: 'adjust',
      } as JoyProjectV1['pluginData'][string],
      [LAYER_TARGETS]: { ...targets, [objectId]: parent.id } as JoyProjectV1['pluginData'][string],
    },
    universalTimeline: {
      ...canonical,
      items: [
        ...canonical.items,
        {
          id: clipId,
          compositionId: root.id,
          trackId,
          elementKind: 'controller',
          startUs: parent.startUs,
          durationUs: parent.durationUs,
          source: { kind: 'controller', id: objectId },
          withinTrackOrder: 0,
        },
      ],
    },
    ...(visual.timelineTrackDeck === undefined
      ? {}
      : {
          timelineTrackDeck: {
            ...visual.timelineTrackDeck,
            rows: [
              ...visual.timelineTrackDeck.rows,
              {
                compositionId: root.id,
                trackId,
                family: 'visual',
                name: 'Adjust',
                order,
                enabled: true,
                locked: false,
              },
            ],
          },
        }),
  };
  validateResult(next);
  return { ...head.bundle, timeline: nextTimeline, visual: next };
}
