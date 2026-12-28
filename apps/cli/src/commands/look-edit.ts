import { createHash } from 'node:crypto';
import {
  BUILT_IN_LOOK_PACKS,
  catalog,
  compileLook,
  resolveLookRun,
  markOverridesFromCommittedKeys,
  type LookAudioBakeInput,
  type LookDefinition,
  type LivingLookIntent,
} from '@joy-media/motion-core';
import { compileTextContentEdit, compileTextTemplateEdit } from '@joy-media/agent-tools';
import {
  JOY_CAPTION_TEMPLATES,
  applyCaptionProjectCommand,
  applyCaptionTemplateToClipStyle,
} from '@joy-media/captions-core';
import {
  canonicalBindingKey,
  normalizeUniversalTimeline,
  type PropertyBindingV2,
} from '@joy-media/project-schema';
import {
  applyPropertyAnimationCommand,
  assertVisualObjectOwnerLocks,
  readLegacyPropertyAnimation,
  VisualObjectOwnerLockError,
  VISUAL_INSPECTOR,
} from '@joy-media/property-system';
import type { ProjectHead } from '@joy-media/project-persistence/desktop';
import type { ProjectDocumentBundle } from '@joy-media/project-persistence';
import type { CliFlags } from '../cli.js';
import { CommandFailure } from '../utils/project-loader.js';
import {
  resolveObjectAppearanceTarget,
  assertOutputAppearanceTarget,
} from './appearance-target.js';

export const LOOK_POLICY = 'joy-media-cli-living-look-v1';
const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/u;
const SHA = /^[a-f0-9]{64}$/u;
const KINDS = ['look.apply', 'look.update', 'look.resetOverrides', 'look.detach'] as const;
type LookKind = (typeof KINDS)[number];

export interface LookAudioAuthority {
  readonly clipId: string;
  readonly assetId: string;
  readonly sha256: string;
  readonly bytes: number;
  readonly startUs: number;
  readonly durationUs: number;
  readonly sourceInUs: number;
  readonly bakeDigest: string;
}
export type NativeLookOperation =
  | { readonly kind: 'look.detach'; readonly instanceId: string; readonly compositionId: string }
  | {
      readonly kind: Exclude<LookKind, 'look.detach'>;
      readonly definitionId: string;
      readonly definitionVersion: number;
      readonly definitionDigest: string;
      readonly compositionId: string;
      readonly instanceId: string;
      readonly bindings: Readonly<Record<string, string>>;
      readonly controls: Readonly<Record<string, number | string | boolean>>;
      readonly resetBindingIds: readonly string[];
      readonly bakeFromAudio: boolean;
      readonly audioAuthority?: LookAudioAuthority;
    };

function fail(code: string, message: string): never {
  throw new CommandFailure(code, message, 2);
}
function invalid(): never {
  return fail(
    'EDIT_LOOK_ARGUMENT_INVALID',
    'Use the declared Look slots, controls, and intent fields with their exact types.',
  );
}
function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function id(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    ID.test(value) &&
    !['__proto__', 'constructor', 'prototype'].includes(value)
  );
}
function exact(value: Record<string, unknown>, keys: readonly string[]): boolean {
  return (
    Object.keys(value).length === keys.length &&
    Object.keys(value).every((key) => keys.includes(key))
  );
}
export function isNativeLookKind(value: unknown): value is LookKind {
  return typeof value === 'string' && (KINDS as readonly string[]).includes(value);
}
export function isNativeLookOperation(value: {
  readonly kind: string;
}): value is NativeLookOperation {
  return isNativeLookKind(value.kind);
}
export function lookDefinitionDigest(definition: LookDefinition): string {
  return createHash('sha256').update(JSON.stringify(definition)).digest('hex');
}
export function lookBakeDigest(bakes: readonly LookAudioBakeInput[]): string {
  return createHash('sha256').update(JSON.stringify(bakes)).digest('hex');
}
export function nativeLookDefinition(
  operation: Exclude<NativeLookOperation, { kind: 'look.detach' }>,
): LookDefinition {
  const definition = BUILT_IN_LOOK_PACKS.find((pack) => pack.id === operation.definitionId);
  if (
    definition === undefined ||
    definition.version !== operation.definitionVersion ||
    lookDefinitionDigest(definition) !== operation.definitionDigest
  )
    fail(
      'EDIT_LOOK_DEFINITION_CHANGED',
      'The pinned built-in Look definition is unavailable or changed.',
    );
  return definition;
}
function validateBindings(
  definition: LookDefinition,
  bindings: unknown,
  complete: boolean,
): asserts bindings is Record<string, string> {
  if (
    !record(bindings) ||
    Object.entries(bindings).some(
      ([key, value]) => !definition.slots.some((slot) => slot.id === key) || !id(value),
    )
  )
    invalid();
  if (complete && definition.slots.some((slot) => slot.required && !id(bindings[slot.id])))
    invalid();
}
function validateControls(
  definition: LookDefinition,
  controls: unknown,
): asserts controls is Record<string, number | string | boolean> {
  if (!record(controls)) invalid();
  for (const [key, value] of Object.entries(controls)) {
    const control = definition.controls.find((control) => control.id === key);
    if (control === undefined) invalid();
    switch (control.kind) {
      case 'scalar':
        if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1)
          invalid();
        break;
      case 'boolean':
        if (typeof value !== 'boolean') invalid();
        break;
      case 'enum':
        if (typeof value !== 'string' || !control.options.includes(value)) invalid();
        break;
      case 'color':
        if (typeof value !== 'string' || !control.palettePairs.some((pair) => pair.id === value))
          invalid();
        break;
      case 'font':
        if (typeof value !== 'string' || !control.families.includes(value)) invalid();
        break;
    }
  }
}
function validateReset(definition: LookDefinition, value: unknown): asserts value is string[] {
  if (
    !Array.isArray(value) ||
    value.length > definition.bindingTargets.length ||
    new Set(value).size !== value.length ||
    value.some(
      (id) =>
        typeof id !== 'string' ||
        !definition.bindingTargets.some((target) => target.bindingId === id),
    )
  )
    invalid();
}
function sameRecord(
  a: Readonly<Record<string, unknown>>,
  b: Readonly<Record<string, unknown>>,
): boolean {
  return (
    Object.keys(a).length === Object.keys(b).length &&
    Object.entries(a).every(([key, value]) => Object.hasOwn(b, key) && b[key] === value)
  );
}
function safeAudioAuthority(value: unknown): value is LookAudioAuthority {
  if (
    !record(value) ||
    !exact(value, [
      'clipId',
      'assetId',
      'sha256',
      'bytes',
      'startUs',
      'durationUs',
      'sourceInUs',
      'bakeDigest',
    ])
  )
    return false;
  return (
    id(value.clipId) &&
    id(value.assetId) &&
    typeof value.sha256 === 'string' &&
    SHA.test(value.sha256) &&
    typeof value.bakeDigest === 'string' &&
    SHA.test(value.bakeDigest) &&
    ['bytes', 'startUs', 'durationUs', 'sourceInUs'].every(
      (key) =>
        typeof value[key] === 'number' && Number.isSafeInteger(value[key]) && value[key] >= 0,
    ) &&
    (value.bytes as number) > 0 &&
    (value.durationUs as number) > 0 &&
    Number.isSafeInteger((value.startUs as number) + (value.durationUs as number))
  );
}
export function readNativeLookOperation(
  value: Record<string, unknown>,
  requestKey: string,
): NativeLookOperation | undefined {
  try {
    if (value.kind === 'look.detach') {
      if (
        !exact(value, ['kind', 'instanceId', 'compositionId']) ||
        !id(value.instanceId) ||
        !id(value.compositionId)
      )
        return undefined;
      return { kind: value.kind, instanceId: value.instanceId, compositionId: value.compositionId };
    }
    if (
      !isNativeLookKind(value.kind) ||
      !id(value.instanceId) ||
      !id(value.compositionId) ||
      !id(value.definitionId) ||
      typeof value.definitionVersion !== 'number' ||
      !Number.isSafeInteger(value.definitionVersion) ||
      value.definitionVersion < 1 ||
      typeof value.definitionDigest !== 'string' ||
      !SHA.test(value.definitionDigest) ||
      typeof value.bakeFromAudio !== 'boolean' ||
      !exact(value, [
        'kind',
        'definitionId',
        'definitionVersion',
        'definitionDigest',
        'compositionId',
        'instanceId',
        'bindings',
        'controls',
        'resetBindingIds',
        'bakeFromAudio',
        ...(value.bakeFromAudio ? ['audioAuthority'] : []),
      ])
    )
      return undefined;
    if (value.kind === 'look.apply' && value.instanceId !== 'look-' + requestKey) return undefined;
    // A historical receipt remains replayable even if its catalog definition changed.
    // Validate the bounded wire shape here; fresh compilation validates the current pack.
    if (
      !record(value.bindings) ||
      Object.keys(value.bindings).length > 64 ||
      Object.entries(value.bindings).some(([key, target]) => !id(key) || !id(target)) ||
      !record(value.controls) ||
      Object.keys(value.controls).length > 64 ||
      Object.entries(value.controls).some(
        ([key, control]) =>
          !id(key) ||
          !(
            typeof control === 'boolean' ||
            (typeof control === 'number' && Number.isFinite(control)) ||
            (typeof control === 'string' && control.length <= 256)
          ),
      ) ||
      !Array.isArray(value.resetBindingIds) ||
      value.resetBindingIds.length > 128 ||
      value.resetBindingIds.some((bindingId) => !id(bindingId)) ||
      new Set(value.resetBindingIds).size !== value.resetBindingIds.length ||
      (value.kind === 'look.resetOverrides'
        ? value.resetBindingIds.length === 0
        : value.resetBindingIds.length !== 0)
    )
      return undefined;
    if (
      value.bakeFromAudio &&
      (!safeAudioAuthority(value.audioAuthority) || value.kind === 'look.resetOverrides')
    )
      return undefined;
    return {
      kind: value.kind,
      definitionId: value.definitionId,
      definitionVersion: value.definitionVersion,
      definitionDigest: value.definitionDigest,
      compositionId: value.compositionId,
      instanceId: value.instanceId,
      bindings: value.bindings as Record<string, string>,
      controls: value.controls as Record<string, number | string | boolean>,
      resetBindingIds: value.resetBindingIds as string[],
      bakeFromAudio: value.bakeFromAudio,
      ...(value.bakeFromAudio
        ? { audioAuthority: value.audioAuthority as LookAudioAuthority }
        : {}),
    };
  } catch {
    return undefined;
  }
}

function assertLookFlags(flags: CliFlags): void {
  const allowed = [
    'project',
    'sqlitePath',
    'expectedRevision',
    'params',
    'json',
    'machine',
    'apply',
    'dryRun',
    ...(flags.machine !== undefined ? ['timeoutMs'] : []),
  ];
  if (
    Object.entries(flags).some(
      ([key, value]) => value !== undefined && value !== false && !allowed.includes(key),
    )
  )
    invalid();
}
export function parseNativeLookOperation(
  args: readonly string[],
  flags: CliFlags,
  head: ProjectHead,
  requestKey: string,
): NativeLookOperation | undefined {
  const kind = args[1];
  if (!isNativeLookKind(kind)) return undefined;
  assertLookFlags(flags);
  if (args.length !== 3 || !id(args[2])) invalid();
  const root = head.bundle.visual.rootCompositionId;
  if (kind === 'look.detach') {
    if (flags.params !== undefined) invalid();
    return { kind, instanceId: args[2], compositionId: root };
  }
  let params: unknown = {};
  if (flags.params !== undefined) {
    if (typeof flags.params !== 'string' || Buffer.byteLength(flags.params, 'utf8') > 6000)
      invalid();
    try {
      params = JSON.parse(flags.params);
    } catch {
      invalid();
    }
  }
  if (!record(params)) invalid();
  const allowed =
    kind === 'look.resetOverrides' ? ['bindingIds'] : ['bindings', 'controls', 'bakeFromAudio'];
  if (Object.keys(params).some((key) => !allowed.includes(key))) invalid();
  const stored = kind === 'look.apply' ? undefined : head.bundle.lookInstances.instances[args[2]];
  if (kind !== 'look.apply' && stored === undefined)
    fail('EDIT_LOOK_INSTANCE_MISSING', 'The saved Look instance is unavailable.');
  const definition = BUILT_IN_LOOK_PACKS.find(
    (pack) => pack.id === (stored?.definitionId ?? args[2]),
  );
  if (
    definition === undefined ||
    (stored !== undefined && stored.definitionVersion !== definition.version)
  )
    fail('EDIT_LOOK_DEFINITION_CHANGED', 'The pinned built-in Look definition is unavailable.');
  if (params.bakeFromAudio !== undefined && typeof params.bakeFromAudio !== 'boolean') invalid();
  validateBindings(definition, params.bindings === undefined ? {} : params.bindings, false);
  validateControls(definition, params.controls === undefined ? {} : params.controls);
  const bindings = {
    ...stored?.entityBindings,
    ...(params.bindings as Record<string, string> | undefined),
  };
  const controls = {
    ...Object.fromEntries(definition.controls.map((control) => [control.id, control.default])),
    ...stored?.controlValues,
    ...(params.controls as Record<string, number | string | boolean> | undefined),
  };
  validateBindings(definition, bindings, true);
  validateControls(definition, controls);
  const reset = kind === 'look.resetOverrides' ? params.bindingIds : [];
  validateReset(definition, reset);
  if (kind === 'look.resetOverrides' && reset.length === 0) invalid();
  return {
    kind,
    definitionId: definition.id,
    definitionVersion: definition.version,
    definitionDigest: lookDefinitionDigest(definition),
    compositionId: root,
    instanceId: stored?.id ?? 'look-' + requestKey,
    bindings,
    controls,
    resetBindingIds: reset,
    bakeFromAudio: params.bakeFromAudio === true,
  };
}

function captionTarget(head: ProjectHead, clipId: string) {
  const visual = head.bundle.visual;
  const matches = Object.values(visual.compositions).flatMap((composition) =>
    composition.tracks.flatMap((track) =>
      track.clips
        .filter((clip) => clip.id === clipId)
        .map((clip) => ({ composition, track, clip })),
    ),
  );
  const match = matches[0];
  if (
    matches.length !== 1 ||
    match === undefined ||
    match.clip.kind !== 'caption' ||
    match.track.kind !== 'caption' ||
    visual.captionDocuments[match.clip.captionDocumentId] === undefined
  )
    fail(
      'EDIT_LOOK_TARGET_INVALID',
      'The Look caption slot requires one uniquely owned saved caption clip and document.',
    );
  const canonical = normalizeUniversalTimeline(visual).document;
  const itemMatches = canonical.items.filter((item) => item.id === clipId);
  if (
    itemMatches.length !== 1 ||
    itemMatches[0]?.compositionId !== match.composition.id ||
    itemMatches[0]?.trackId !== match.track.id ||
    itemMatches[0]?.source.kind !== 'caption' ||
    itemMatches[0]?.source.id !== match.clip.captionDocumentId
  )
    fail('EDIT_LOOK_TARGET_INVALID', 'The saved caption and canonical Look target disagree.');
  const tracks = normalizeUniversalTimeline(visual).items.filter(
    (item) => item.id === clipId && item.compositionId === match.composition.id,
  );
  const native =
    head.bundle.timeline.compositions[match.composition.id]?.tracks.filter(
      (track) => track.id === match.track.id,
    ) ?? [];
  if (tracks.length !== 1 || native.length > 1)
    fail('EDIT_LOOK_TARGET_INVALID', 'The caption track owner is ambiguous.');
  if (
    match.track.locked === true ||
    native.some((track) => track.locked === true) ||
    tracks.some((track) => track.trackLocked === true)
  )
    fail('EDIT_TRACK_LOCKED', 'Unlock the Look target track before editing.');
  return match.clip;
}
function validateTargets(
  head: ProjectHead,
  definition: LookDefinition,
  bindings: Readonly<Record<string, string>>,
): void {
  for (const slot of definition.slots) {
    const target = bindings[slot.id];
    if (target === undefined) continue;
    if (slot.ownerKind === 'caption-clip') {
      captionTarget(head, target);
      continue;
    }
    const object = head.bundle.visual.visualObjects[target];
    if (object === undefined || object.kind === 'camera')
      fail('EDIT_LOOK_TARGET_INVALID', 'The Look visual slot requires a saved renderable object.');
    // Look timing belongs to the root, but the actual unique visual owner
    // may live in a child composition just as it does in the Desktop picker.
    resolveObjectAppearanceTarget(head, { objectId: target });
    if (
      definition.bindingTargets.some(
        (binding) => binding.ownerSlotId === slot.id && binding.channel === 'text-template',
      ) &&
      object.kind !== 'text'
    )
      fail('EDIT_LOOK_TARGET_INVALID', 'This Look template slot requires a saved text object.');
  }
}
function validateOldLiveOwners(head: ProjectHead, instanceId: string): void {
  const stored = head.bundle.lookInstances.instances[instanceId];
  if (stored === undefined)
    fail('EDIT_LOOK_INSTANCE_MISSING', 'The saved Look instance is unavailable.');
  if (stored.compositionId !== head.bundle.visual.rootCompositionId)
    fail('EDIT_LOOK_SCOPE_MISMATCH', 'The saved Look belongs to a different composition.');
  for (const target of Object.values(stored.entityBindings)) {
    if (head.bundle.visual.visualObjects[target] !== undefined) {
      try {
        assertVisualObjectOwnerLocks(
          { visual: head.bundle.visual, timeline: head.bundle.timeline },
          target,
        );
      } catch (error) {
        if (error instanceof VisualObjectOwnerLockError)
          fail(
            error.code === 'locked' ? 'EDIT_TRACK_LOCKED' : 'EDIT_LOOK_TARGET_INVALID',
            error.code === 'locked'
              ? 'Unlock the saved Look visual owner before editing.'
              : 'The saved Look visual owner is unavailable.',
          );
        throw error;
      }
    }
    const hasCaption = Object.values(head.bundle.visual.compositions).some((c) =>
      c.tracks.some((t) => t.clips.some((c) => c.id === target && c.kind === 'caption')),
    );
    if (hasCaption) captionTarget(head, target);
  }
}
export function compileNativeLook(
  head: ProjectHead,
  operation: NativeLookOperation,
  audioBakes?: readonly LookAudioBakeInput[],
): ProjectDocumentBundle {
  assertOutputAppearanceTarget(head);
  if (operation.compositionId !== head.bundle.visual.rootCompositionId)
    fail('EDIT_LOOK_SCOPE_MISMATCH', 'The reviewed Look composition changed.');
  if (operation.kind !== 'look.apply') validateOldLiveOwners(head, operation.instanceId);
  if (
    operation.kind === 'look.apply' &&
    Object.hasOwn(head.bundle.lookInstances.instances, operation.instanceId)
  )
    fail('EDIT_LOOK_INSTANCE_CONFLICT', 'The requested Look instance identity already exists.');
  let intent: LivingLookIntent;
  if (operation.kind === 'look.detach')
    intent = { kind: 'detach', instanceId: operation.instanceId };
  else {
    const definition = nativeLookDefinition(operation);
    validateBindings(definition, operation.bindings, true);
    validateControls(definition, operation.controls);
    validateReset(definition, operation.resetBindingIds);
    if (
      definition.controls.some((control) => !Object.hasOwn(operation.controls, control.id)) ||
      (operation.kind === 'look.resetOverrides'
        ? operation.resetBindingIds.length === 0
        : operation.resetBindingIds.length !== 0)
    )
      invalid();
    validateTargets(head, definition, operation.bindings);
    if (
      operation.bakeFromAudio &&
      (operation.audioAuthority === undefined ||
        audioBakes === undefined ||
        lookBakeDigest(audioBakes) !== operation.audioAuthority.bakeDigest)
    )
      fail(
        'EDIT_LOOK_AUDIO_CHANGED',
        'The verified audio bake is missing or changed. Prepare a fresh Look plan.',
      );
    if (!operation.bakeFromAudio && audioBakes !== undefined)
      fail('EDIT_LOOK_AUDIO_CHANGED', 'This Look plan does not authorize an audio bake.');
    const stored = head.bundle.lookInstances.instances[operation.instanceId];
    if (stored !== undefined) {
      validateReset(definition, stored.overriddenBindingIds);
      // The shared resolver merges saved values. Validate that exact effective
      // map before it can re-persist an undeclared stored control.
      validateControls(definition, { ...stored.controlValues, ...operation.controls });
      // The shared update resolver merges saved values. The reviewed operation
      // must therefore explicitly pin every value that merge could retain.
      if (
        Object.keys(stored.entityBindings).some((slot) => !Object.hasOwn(operation.bindings, slot))
      )
        invalid();
    }
    if (
      stored !== undefined &&
      (stored.definitionId !== operation.definitionId ||
        stored.definitionVersion !== operation.definitionVersion)
    )
      fail(
        'EDIT_LOOK_DEFINITION_CHANGED',
        'The stored Look definition differs from the prepared intent.',
      );
    intent =
      operation.kind === 'look.apply'
        ? {
            kind: 'apply',
            definitionId: operation.definitionId,
            definitionVersion: operation.definitionVersion,
            entityBindings: operation.bindings,
            controlValues: operation.controls,
            ...(audioBakes === undefined ? {} : { audioBakes }),
          }
        : operation.kind === 'look.update'
          ? {
              kind: 'update',
              instanceId: operation.instanceId,
              nextEntityBindings: operation.bindings,
              nextControlValues: operation.controls,
              ...(audioBakes === undefined ? {} : { audioBakes }),
            }
          : {
              kind: 'reset',
              instanceId: operation.instanceId,
              bindingIds: operation.resetBindingIds,
            };
    if (
      operation.kind === 'look.resetOverrides' &&
      (!sameRecord(operation.bindings, stored?.entityBindings ?? {}) ||
        !sameRecord(operation.controls, {
          ...Object.fromEntries(
            definition.controls.map((control) => [control.id, control.default]),
          ),
          ...stored?.controlValues,
        }))
    )
      fail('EDIT_LOOK_SCOPE_MISMATCH', 'Reset must retain the saved Look bindings and controls.');
  }
  const resolution = resolveLookRun(
    { visualProject: head.bundle.visual, lookInstances: head.bundle.lookInstances },
    intent,
    { resolvedFonts: {}, availableFonts: [], makeInstanceId: () => operation.instanceId },
  );
  if (resolution.kind === 'blocked')
    fail('EDIT_LOOK_COMPILE_REJECTED', 'The saved Look cannot be resolved: ' + resolution.reason);
  if (resolution.kind === 'detach')
    return { ...head.bundle, lookInstances: resolution.lookInstancesWrite };
  const compiled = compileLook(resolution.compileInput);
  if (!compiled.ok)
    fail(
      'EDIT_LOOK_COMPILE_REJECTED',
      'The Look compiler rejected the declared controls or bindings.',
    );
  let visual = head.bundle.visual;
  const writtenChannels = new Set<string>();
  const replacementBindingIds = new Set([
    ...(resolution.compileInput.resetBindingIds ?? []),
    ...(resolution.compileInput.audioBakes ?? []).map((bake) => bake.bindingId),
  ]);
  const replacementChannels = new Set(
    compiled.operations.flatMap((step) =>
      step.kind === 'motion.setKeyframe' && replacementBindingIds.has(step.bindingId)
        ? [
            canonicalBindingKey({
              ownerKind: step.ownerKind,
              ownerId: step.ownerId,
              propertyId: step.propertyId,
              timeDomain: step.timeDomain,
            }),
          ]
        : [],
    ),
  );
  for (const step of compiled.operations) {
    if (step.kind === 'motion.setKeyframe') {
      const binding: PropertyBindingV2 = {
        ownerKind: step.ownerKind,
        ownerId: step.ownerId,
        propertyId: step.propertyId,
        timeDomain: step.timeDomain,
      };
      if (
        binding.ownerKind !== 'visual-object' ||
        binding.timeDomain !== 'composition' ||
        !VISUAL_INSPECTOR.some(
          (descriptor) => descriptor.kind === 'number' && descriptor.key === binding.propertyId,
        )
      )
        fail('EDIT_LOOK_COMPILE_REJECTED', 'The Look emitted an unsupported motion channel.');
      const channel = canonicalBindingKey(binding);
      if (!replacementChannels.has(channel)) {
        const keyframe = {
          timeUs: step.timeUs,
          value: step.value,
          interpolation: step.interpolation,
        };
        const kind =
          binding.propertyId === 'rotationDeg' ? ('angle' as const) : ('scalar' as const);
        const hasExisting =
          visual.propertyAnimations?.[channel] !== undefined ||
          readLegacyPropertyAnimation(visual, binding) !== undefined;
        visual = applyPropertyAnimationCommand(
          visual,
          hasExisting
            ? { type: 'propertyAnimation.setKey', payload: { binding, key: { kind, keyframe } } }
            : {
                type: 'propertyAnimation.replace',
                payload: { binding, value: { kind, curve: { keyframes: [keyframe] } } },
              },
        ).project;
        continue;
      }
      if (writtenChannels.has(channel)) continue;
      writtenChannels.add(channel);
      const keys = new Map<
        number,
        { timeUs: number; value: number; interpolation: typeof step.interpolation }
      >();
      for (const candidate of compiled.operations) {
        if (
          candidate.kind === 'motion.setKeyframe' &&
          canonicalBindingKey({
            ownerKind: candidate.ownerKind,
            ownerId: candidate.ownerId,
            propertyId: candidate.propertyId,
            timeDomain: candidate.timeDomain,
          }) === channel
        )
          keys.set(candidate.timeUs, {
            timeUs: candidate.timeUs,
            value: candidate.value,
            interpolation: candidate.interpolation,
          });
      }
      const kind = binding.propertyId === 'rotationDeg' ? ('angle' as const) : ('scalar' as const);
      visual = applyPropertyAnimationCommand(visual, {
        type: 'propertyAnimation.replace',
        payload: {
          binding,
          value: {
            kind,
            curve: { keyframes: [...keys.values()].sort((a, b) => a.timeUs - b.timeUs) },
          },
        },
      }).project;
    } else if (step.kind === 'text.setTemplate') {
      const result = compileTextTemplateEdit(visual, step);
      if (!result.ok) fail(result.error.code, result.error.message);
      visual = result.document;
    } else if (step.kind === 'text.setContent') {
      const result = compileTextContentEdit(visual, step);
      if (!result.ok) fail(result.error.code, result.error.message);
      visual = result.document;
    } else if (step.kind === 'caption.setTemplate') {
      const clip = captionTarget(
        { ...head, bundle: { ...head.bundle, visual } },
        step.captionClipId,
      );
      const template = JOY_CAPTION_TEMPLATES.find((t) => t.id === step.templateId);
      if (template === undefined)
        fail('EDIT_LOOK_COMPILE_REJECTED', 'The Look emitted an unavailable caption template.');
      visual = applyCaptionProjectCommand(visual, {
        type: 'caption.setClipStyle',
        payload: { clipId: clip.id, style: applyCaptionTemplateToClipStyle(template, clip.style) },
      }).project;
    } else fail('EDIT_LOOK_COMPILE_REJECTED', 'The Look emitted an unsupported operation.');
  }
  return { ...head.bundle, visual, lookInstances: resolution.lookInstancesWrite };
}

export function markNativeLookOverrides(
  before: ProjectDocumentBundle,
  after: ProjectDocumentBundle,
  operation: { readonly kind: string; readonly objectId?: string; readonly propertyId?: string },
): ProjectDocumentBundle {
  const old = before.visual.propertyAnimations ?? {},
    next = after.visual.propertyAnimations ?? {};
  const changed = new Set(
    [...Object.keys(old), ...Object.keys(next)].filter(
      (key) => JSON.stringify(old[key]) !== JSON.stringify(next[key]),
    ),
  );
  if (
    changed.size > 0 &&
    operation.kind.startsWith('motion.') &&
    operation.objectId !== undefined &&
    operation.propertyId !== undefined
  ) {
    const property = operation.propertyId.replace(/^visual\.transform\./u, '');
    changed.add(
      canonicalBindingKey({
        ownerKind: 'visual-object',
        ownerId: operation.objectId,
        propertyId: property,
        timeDomain: 'composition',
      }),
    );
  }
  const lookInstances = markOverridesFromCommittedKeys(
    before.lookInstances,
    new Map(BUILT_IN_LOOK_PACKS.map((pack) => [pack.id, pack])),
    changed,
  );
  return lookInstances === before.lookInstances ? after : { ...after, lookInstances };
}
export function readNativeLooks(head: ProjectHead, instanceId?: string) {
  if (instanceId !== undefined && !id(instanceId)) invalid();
  const instances = Object.values(head.bundle.lookInstances.instances).filter(
    (instance) => instanceId === undefined || instance.id === instanceId,
  );
  if (instanceId !== undefined && instances.length === 0)
    fail('EDIT_LOOK_INSTANCE_MISSING', 'The saved Look instance is unavailable.');
  return {
    version: 1,
    kind: 'look-catalog',
    projectId: head.projectId,
    baseRevision: head.revision,
    packs: catalog(BUILT_IN_LOOK_PACKS, { availableFonts: [] }).map((entry) => ({
      ...entry,
      definitionDigest: lookDefinitionDigest(entry.definition),
    })),
    instances: instances.map((instance) => ({
      ...instance,
      orphaned: Object.entries(instance.entityBindings).some(([slot, target]) => {
        const definition = BUILT_IN_LOOK_PACKS.find((pack) => pack.id === instance.definitionId);
        if (definition?.slots.find((s) => s.id === slot)?.ownerKind === 'caption-clip')
          return !Object.values(head.bundle.visual.compositions).some((c) =>
            c.tracks.some((t) => t.clips.some((c) => c.id === target && c.kind === 'caption')),
          );
        return head.bundle.visual.visualObjects[target] === undefined;
      }),
    })),
  };
}
