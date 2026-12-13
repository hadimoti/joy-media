import {
  applyScenePlacementToBundle,
  applyTransaction,
  compileSceneImportAndPlace,
  compileScenePlaceExisting,
  compileScenePlacePreset,
  ScenePlacementError,
  type CommandTransaction,
  type SpikeCommand,
} from '@joy-media/commands';
import {
  canonicalBindingKey,
  type GlbImportResult,
  type AssetRecordV1,
  type JoyProjectV1,
  type LookInstancesDocument,
  type PropertyBindingV2,
  type SpikeProject,
} from '@joy-media/project-schema';
import type { JoyCodePlanOperationV1 } from '@joy-media/agent-tools';
import {
  VISUAL_INSPECTOR,
  applyPropertyAnimationCommand,
  readLegacyPropertyAnimation,
} from '@joy-media/property-system';
import { canonicalJson, sha256Hex } from '@joy-media/workflow-engine';
import { compileJoyCodeTimelineOperations } from './joy-code-timeline-compiler.js';
import { compileJoyCodeTextOperation } from './joy-code-text-operations.js';
import { compileJoyCodeCaptionOperation } from './joy-code-caption-operations.js';
import { compileJoyCodeTransitionOperation } from './joy-code-transition-operations.js';
import { resolveJoyCodeOperationReferences } from './joy-code-operation-references.js';
import { joyCodeAssetDescriptorsFromProject } from './joy-code-asset-descriptors.js';
import { audioStateFromProject } from './timeline-presentation.js';
import { buildMediaPlacementDocument } from './place-timeline-element.js';
import { readClipObjectMap, writeClipMediaKind } from './sticker-bindings.js';
import { prepareTimelinePresentation } from './timeline-presentation.js';

export interface JoyCodeCompoundCompilerInput {
  readonly planId: string;
  readonly baseRevision: string;
  readonly timeline: SpikeProject;
  readonly visualProject: JoyProjectV1;
  /**
   * Retained temporarily so existing host call sites stay source-compatible.
   * Timeline asset authority ignores this bare-ID list and derives trusted
   * descriptors from visualProject.assets for every compile.
   */
  readonly registeredAssetIds?: readonly string[];
  /** Host-only originals verified for the current run. Never sourced from model arguments. */
  readonly stockAssets?: ReadonlyMap<string, { readonly record: AssetRecordV1 }>;
  readonly operations: readonly JoyCodePlanOperationV1[];
  /**
   * The full next Look Instances document to persist atomically with these
   * operations (R2 / GAP 1b). Set only by the Living Look apply / update /
   * reset / detach path. It is folded into `operationDigest` so the write is
   * bound to the same approval as the keyframes; when absent, the digest and
   * the draft are byte-identical to before.
   */
  readonly lookInstances?: LookInstancesDocument;
  readonly resolvedGlbImports?: ReadonlyMap<string, GlbImportResult>;
}

export interface JoyCodeCompoundGroup {
  readonly kind: 'timeline' | 'text' | 'caption' | 'transition' | 'motion' | 'scene';
  readonly operationId: string;
  readonly summary: string;
  readonly affectedIds: readonly string[];
  readonly insertedStockAssetId?: string;
}

export interface JoyCodeCompoundDraft {
  readonly planId: string;
  readonly baseRevision: string;
  /** Canonical SHA-256 over the bounded model operations and revision. */
  readonly operationDigest: string;
  readonly proposalHash: string;
  readonly timeline: CommandTransaction | undefined;
  readonly document: JoyProjectV1;
  /** Explicit because immutable prepared snapshots no longer share live object identity. */
  readonly documentChanged: boolean;
  /**
   * The full next Look Instances document to write on approval, or absent for a
   * change that touches no Look. Bound into `operationDigest`.
   */
  readonly lookInstances?: LookInstancesDocument;
  readonly groups: readonly JoyCodeCompoundGroup[];
  readonly warnings: readonly string[];
  readonly requiresManualApproval: true;
}

export type JoyCodeCompoundCompileResult =
  | ({ readonly ok: true } & JoyCodeCompoundDraft)
  | {
      readonly ok: false;
      readonly error: {
        readonly code: string;
        readonly message: string;
        readonly operationId?: string;
      };
    };

const ANIMATABLE_VISUAL_PROPERTIES = new Set([
  'x',
  'y',
  'scaleX',
  'scaleY',
  'rotationDeg',
  'opacity',
]);

const MOTION_PROPERTY_NAMES: Readonly<Record<string, string>> = {
  x: 'Position X',
  y: 'Position Y',
  scaleX: 'Scale X',
  scaleY: 'Scale Y',
  rotationDeg: 'Rotation',
  opacity: 'Opacity',
  positionZ: 'Depth',
};

/** The name a person sees on the approval card (never the internal property id). */
export function motionPropertyName(propertyId: string): string {
  return MOTION_PROPERTY_NAMES[propertyId] ?? 'Property';
}

/** Microseconds as seconds with at most three decimals: 4800000 -> "4.8 s". */
export function formatSecondsLabel(timeUs: number): string {
  const seconds = Math.round(timeUs / 1000) / 1000;
  return `${Number.isInteger(seconds) ? seconds.toFixed(0) : String(seconds)} s`;
}

function assertSupportedMotionBinding(document: JoyProjectV1, binding: PropertyBindingV2): void {
  if (binding.ownerKind !== 'visual-object')
    throw new RangeError(`motion owner kind "${binding.ownerKind}" is not implemented`);
  if (binding.timeDomain !== 'composition')
    throw new RangeError(`motion time domain "${binding.timeDomain}" is not implemented`);
  if (document.visualObjects[binding.ownerId] === undefined)
    throw new RangeError(`visual object "${binding.ownerId}" does not exist`);
  if (!ANIMATABLE_VISUAL_PROPERTIES.has(binding.propertyId))
    throw new RangeError(`visual property "${binding.propertyId}" is not animatable`);
  const descriptor = VISUAL_INSPECTOR.find((candidate) => candidate.key === binding.propertyId);
  if (descriptor?.kind !== 'number')
    throw new RangeError(`visual property "${binding.propertyId}" is not animatable`);
}

export function compileJoyCodeCompoundDraft(
  input: JoyCodeCompoundCompilerInput,
): JoyCodeCompoundCompileResult {
  if (input.operations.length === 0 && input.lookInstances === undefined)
    return {
      ok: false,
      error: { code: 'JOY_CODE_COMPOUND_EMPTY', message: 'Joy Code plan contains no operations' },
    };
  // A Look-Instances-only compound (agent `look_detach`, GAP 5) carries zero
  // visual operations: the instance record is dropped and the authored keyframes
  // stay as ordinary editable animation. It still stages, previews (no diff),
  // approves and undoes through the same compound journal — `lookInstances` is
  // folded into `operationDigest` below exactly as for a keyframe-bearing Look
  // change, so the write is bound to one approval.
  const additions: Record<string, AssetRecordV1> = {};
  for (const operation of input.operations) {
    if (operation.kind !== 'timeline.insertExistingAsset') continue;
    const asset = input.stockAssets?.get(operation.assetId)?.record;
    if (
      asset &&
      asset.id === operation.assetId &&
      !Object.hasOwn(input.visualProject.assets, asset.id)
    )
      additions[asset.id] = asset;
  }
  const addStock = Object.keys(additions).length > 0;
  let document = addStock
    ? { ...input.visualProject, assets: { ...input.visualProject.assets, ...additions } }
    : input.visualProject;
  const registeredAssets = joyCodeAssetDescriptorsFromProject(document);
  const resolvedReferences = resolveJoyCodeOperationReferences(input.planId, input.operations);
  if (!resolvedReferences.ok) return { ok: false, error: resolvedReferences.error };
  const operations = resolvedReferences.operations;
  const byId = new Map(operations.map((operation) => [operation.id, operation]));
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const ordered: JoyCodePlanOperationV1[] = [];
  const visit = (id: string): string | undefined => {
    if (visiting.has(id)) return 'JOY_CODE_COMPOUND_DEPENDENCY_CYCLE';
    if (visited.has(id)) return undefined;
    const operation = byId.get(id);
    if (operation === undefined) return `JOY_CODE_COMPOUND_DEPENDENCY_MISSING:${id}`;
    visiting.add(id);
    for (const dependency of operation.dependsOn) {
      const error = visit(dependency);
      if (error !== undefined) return error;
    }
    visiting.delete(id);
    visited.add(id);
    ordered.push(operation);
    return undefined;
  };
  for (const operation of operations) {
    const error = visit(operation.id);
    if (error !== undefined)
      return {
        ok: false,
        error: {
          code: error.split(':')[0]!,
          message: error.includes(':')
            ? error.slice(error.indexOf(':') + 1)
            : 'operation dependencies are invalid',
          operationId: operation.id,
        },
      };
  }

  let timeline = input.timeline;
  let audio = audioStateFromProject(document);
  const commands: SpikeCommand[] = [];
  const groups: JoyCodeCompoundGroup[] = [];
  for (const operation of ordered) {
    const operationIndex = operations.findIndex((candidate) => candidate.id === operation.id);
    if (operation.kind.startsWith('timeline.')) {
      const result = compileJoyCodeTimelineOperations({
        planId: input.planId,
        project: timeline,
        operations: [operation],
        registeredAssets,
        operationIndex,
      });
      if (!result.ok) return { ok: false, error: result.error };
      try {
        const transaction = {
          label: `Joy Code ${operation.kind}`,
          commands: result.commands,
        };
        const beforeTimeline = timeline;
        timeline = applyTransaction(timeline, transaction).project;
        if (operation.kind === 'timeline.insertExistingAsset') {
          const asset = document.assets[operation.assetId];
          if (asset?.kind === 'image') {
            const insert = result.commands[0];
            if (
              insert?.type !== 'timeline.insertClip' ||
              insert.payload.clip.kind !== 'video' ||
              insert.payload.clip.assetId !== asset.id
            )
              throw new Error('Missing image clip.');
            const clipId = insert.payload.clip.id;
            if (
              Object.hasOwn(readClipObjectMap(document), clipId) ||
              document.universalTimeline?.items.some((item) => item.id === clipId)
            )
              throw new Error('Image clip binding already exists.');
            // Spike stores stills as video-shaped clips. Bind the image before
            // general timeline preparation can infer a video source from it.
            const placed = buildMediaPlacementDocument({
              baseProject: document,
              asset: { ...asset, kind: 'image' },
              clipId,
              planned: insert.payload,
            });
            if (placed === document) throw new Error('Image controller already exists.');
            // Keep the exact trusted asset, including all provenance and descriptor fields.
            document = writeClipMediaKind({ ...placed, assets: document.assets }, clipId, 'image');
          }
        }
        const prepared = prepareTimelinePresentation(document, audio, beforeTimeline, transaction);
        document = prepared.project;
        audio = prepared.audio;
      } catch (error) {
        return {
          ok: false,
          error: {
            code: 'JOY_CODE_COMPOUND_TIMELINE_REJECTED',
            message: error instanceof Error ? error.message : 'timeline command rejected',
            operationId: operation.id,
          },
        };
      }
      commands.push(...result.commands);
      groups.push({
        kind: 'timeline',
        operationId: operation.id,
        summary: result.diffs[0]?.summary ?? operation.kind,
        affectedIds: result.affectedIds,
        ...(operation.kind === 'timeline.insertExistingAsset' &&
        input.stockAssets?.has(operation.assetId)
          ? { insertedStockAssetId: operation.assetId }
          : {}),
      });
      continue;
    }
    if (operation.kind.startsWith('text.')) {
      const result = compileJoyCodeTextOperation({
        planId: input.planId,
        operationIndex,
        timeline,
        visualProject: document,
        operation: operation as Extract<
          JoyCodePlanOperationV1,
          { kind: 'text.insertTemplate' | 'text.setContent' | 'text.setTemplate' }
        >,
      });
      if (!result.ok) return { ok: false, error: result.error };
      document = result.document;
      if (result.timeline.commands.length > 0) {
        try {
          timeline = applyTransaction(timeline, result.timeline).project;
        } catch (error) {
          return {
            ok: false,
            error: {
              code: 'JOY_CODE_COMPOUND_TIMELINE_REJECTED',
              message: error instanceof Error ? error.message : 'text timeline command rejected',
              operationId: operation.id,
            },
          };
        }
        commands.push(...result.timeline.commands);
      }
      groups.push({
        kind: 'text',
        operationId: operation.id,
        summary: result.label,
        affectedIds: result.affectedIds,
      });
      continue;
    }
    if (operation.kind === 'motion.setKeyframe') {
      try {
        const binding = operation.binding as PropertyBindingV2;
        assertSupportedMotionBinding(document, binding);
        if (
          (binding.propertyId === 'rotationDeg' && operation.key.kind !== 'angle') ||
          (binding.propertyId !== 'rotationDeg' && operation.key.kind !== 'scalar')
        )
          throw new RangeError(
            `key kind "${operation.key.kind}" does not match ${binding.propertyId}`,
          );
        const keyframe = {
          timeUs: operation.key.timeUs,
          value: operation.key.value,
          interpolation: operation.key.interpolation,
          ...(operation.key.bezier === undefined ? {} : { bezier: operation.key.bezier }),
        } as const;
        const hasExistingAnimation =
          document.propertyAnimations?.[canonicalBindingKey(binding)] !== undefined ||
          readLegacyPropertyAnimation(document, binding) !== undefined;
        const result = !hasExistingAnimation
          ? applyPropertyAnimationCommand(document, {
              type: 'propertyAnimation.replace',
              payload: {
                binding,
                value: { kind: operation.key.kind, curve: { keyframes: [keyframe] } },
              },
            })
          : applyPropertyAnimationCommand(document, {
              type: 'propertyAnimation.setKey',
              payload: {
                binding,
                key: { kind: operation.key.kind, keyframe },
              },
            });
        document = result.project;
        groups.push({
          kind: 'motion',
          operationId: operation.id,
          summary: `Animate ${motionPropertyName(operation.binding.propertyId)} at ${formatSecondsLabel(operation.key.timeUs)}`,
          affectedIds: [binding.ownerId, binding.propertyId],
        });
      } catch (error) {
        return {
          ok: false,
          error: {
            code: 'JOY_CODE_MOTION_KEYFRAME_REJECTED',
            message: error instanceof Error ? error.message : 'keyframe rejected',
            operationId: operation.id,
          },
        };
      }
      continue;
    }
    if (operation.kind === 'motion.removeKeyframe') {
      try {
        const binding = operation.binding as PropertyBindingV2;
        assertSupportedMotionBinding(document, binding);
        const result = applyPropertyAnimationCommand(document, {
          type: 'propertyAnimation.removeKey',
          payload: { binding, timeUs: operation.timeUs },
        });
        document = result.project;
        groups.push({
          kind: 'motion',
          operationId: operation.id,
          summary: `Remove ${motionPropertyName(operation.binding.propertyId)} animation at ${formatSecondsLabel(operation.timeUs)}`,
          affectedIds: [binding.ownerId, binding.propertyId],
        });
      } catch (error) {
        return {
          ok: false,
          error: {
            code: 'JOY_CODE_MOTION_KEYFRAME_REJECTED',
            message: error instanceof Error ? error.message : 'keyframe removal rejected',
            operationId: operation.id,
          },
        };
      }
      continue;
    }
    if (operation.kind.startsWith('caption.')) {
      const result = compileJoyCodeCaptionOperation({
        project: document,
        operation: operation as Extract<JoyCodePlanOperationV1, { kind: `caption.${string}` }>,
      });
      if (!result.ok) return { ok: false, error: result.error };
      document = result.project;
      groups.push({
        kind: 'caption',
        operationId: operation.id,
        summary: result.summary,
        affectedIds: result.affectedIds,
      });
      continue;
    }
    if (operation.kind.startsWith('scene.')) {
      try {
        const sceneOp = operation as Extract<
          JoyCodePlanOperationV1,
          { kind: 'scene.importAndPlace' | 'scene.placeScene' | 'scene.placePreset' }
        >;
        const commonArgs = {
          timeline,
          project: document,
          ...(sceneOp.compositionId === undefined ? {} : { compositionId: sceneOp.compositionId }),
          targetTrack: sceneOp.targetTrack,
          startUs: sceneOp.startUs,
          durationUs: sceneOp.durationUs,
          ...(sceneOp.sourceInUs === undefined ? {} : { sourceInUs: sceneOp.sourceInUs }),
          ...(sceneOp.camera === undefined ? {} : { camera: sceneOp.camera }),
          ...(sceneOp.lighting === undefined ? {} : { lighting: sceneOp.lighting }),
          ...(sceneOp.take === undefined ? {} : { take: sceneOp.take }),
          ...(sceneOp.playbackMode === undefined ? {} : { playbackMode: sceneOp.playbackMode }),
          ...(sceneOp.loopDurationUs === undefined
            ? {}
            : { loopDurationUs: sceneOp.loopDurationUs }),
          ...(sceneOp.clipId === undefined ? {} : { clipId: sceneOp.clipId }),
          ...(sceneOp.newTrackId === undefined ? {} : { newTrackId: sceneOp.newTrackId }),
          ...(sceneOp.newTrackName === undefined ? {} : { newTrackName: sceneOp.newTrackName }),
        };
        let compiled;
        if (sceneOp.kind === 'scene.importAndPlace') {
          const imported =
            sceneOp.glbPath !== undefined
              ? input.resolvedGlbImports?.get(sceneOp.glbPath)
              : undefined;
          if (imported !== undefined) {
            compiled = compileSceneImportAndPlace({
              ...commonArgs,
              imported,
              ...(sceneOp.sceneId === undefined ? {} : { sceneId: sceneOp.sceneId }),
            });
          } else if (
            sceneOp.presetFallback !== undefined &&
            sceneOp.scultaSource === undefined &&
            sceneOp.scultaInlineSource === undefined
          ) {
            compiled = compileScenePlacePreset({
              ...commonArgs,
              presetId: sceneOp.presetFallback,
              ...(sceneOp.sceneId === undefined ? {} : { sceneId: sceneOp.sceneId }),
            });
          } else {
            return {
              ok: false,
              error: {
                code: 'JOY_CODE_SCENE_IMPORT_HOST_REQUIRED',
                message: 'GLB files must be resolved via host intake before compiling.',
                operationId: operation.id,
              },
            };
          }
        } else if (sceneOp.kind === 'scene.placeScene') {
          compiled = compileScenePlaceExisting({
            ...commonArgs,
            sceneId: sceneOp.sceneId,
            ...(sceneOp.activeCameraNodeId === undefined
              ? {}
              : { activeCameraNodeId: sceneOp.activeCameraNodeId }),
          });
        } else {
          compiled = compileScenePlacePreset({
            ...commonArgs,
            presetId: sceneOp.presetId,
            ...(sceneOp.sceneId === undefined ? {} : { sceneId: sceneOp.sceneId }),
          });
        }
        const nextBundle = applyScenePlacementToBundle({ timeline, visual: document }, compiled);
        timeline = nextBundle.timeline;
        document = nextBundle.visual;
        commands.push(...compiled.timeline.commands);
        groups.push({
          kind: 'scene',
          operationId: operation.id,
          summary: compiled.label,
          affectedIds: [compiled.sceneId, compiled.clipId, compiled.trackId],
        });
      } catch (error) {
        return {
          ok: false,
          error: {
            code: error instanceof ScenePlacementError ? error.code : 'JOY_CODE_SCENE_REJECTED',
            message: error instanceof Error ? error.message : 'scene placement rejected',
            operationId: operation.id,
          },
        };
      }
      continue;
    }
    const result = compileJoyCodeTransitionOperation({
      project: document,
      timeline,
      planId: input.planId,
      operationIndex,
      operation: operation as Extract<
        JoyCodePlanOperationV1,
        { kind: 'transition.addAtJunction' | 'transition.remove' }
      >,
    });
    if (!result.ok) return { ok: false, error: result.error };
    document = result.project;
    groups.push({
      kind: 'transition',
      operationId: operation.id,
      summary: result.summary,
      affectedIds: result.affectedIds,
    });
  }
  const operationDigest = sha256Hex(
    canonicalJson({
      version: 1,
      baseRevision: input.baseRevision,
      operations: input.operations,
      ...(addStock ? { stockAssets: additions } : {}),
      // Absent for every non-Look change -> the digest is byte-identical to before.
      ...(input.lookInstances === undefined ? {} : { lookInstances: input.lookInstances }),
    }),
  );
  const draft: JoyCodeCompoundDraft = {
    planId: input.planId,
    baseRevision: input.baseRevision,
    operationDigest,
    proposalHash: `joy-code-proposal-${operationDigest}`,
    timeline:
      commands.length === 0 ? undefined : { label: `Joy Code plan ${input.planId}`, commands },
    document,
    documentChanged: document !== input.visualProject,
    ...(input.lookInstances === undefined ? {} : { lookInstances: input.lookInstances }),
    groups,
    warnings: [],
    requiresManualApproval: true,
  };
  return { ok: true, ...draft };
}
