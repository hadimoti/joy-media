import type {
  AssetRecordV1,
  JoyProjectV1,
  MarkerV1,
  VisualObjectTransformV1,
  VisualObjectV1,
} from '@joy-media/project-schema';
import type { ColorGradeV2 } from '@joy-media/project-schema';
import { createIdentityColorGrade } from '@joy-media/project-schema';
import { applyCaptionProjectCommand } from '@joy-media/captions-core';
import type { CaptionCommand } from '@joy-media/captions-core';
import { applyMotionProjectCommand } from '@joy-media/motion-core';
import type {
  MotionCommand,
  AddEffectCommand,
  RemoveEffectCommand,
  ReorderEffectCommand,
  ToggleEffectCommand,
  SetEffectParamCommand,
  ClearEffectsCommand,
  ReplaceEffectCommand,
} from '@joy-media/motion-core';
import type { PropertyAnimationCommand } from './property-animation-commands.js';
import { applyPropertyAnimationCommand } from './property-animation-commands.js';
import { applyStoryboardCommand } from './storyboard-commands.js';
import type { StoryboardCommand } from './storyboard-commands.js';
export type { StoryboardCommand, StoryboardCardValues } from './storyboard-commands.js';
export {
  attachCharacterRefToStoryboardCards,
  duplicateStoryboardAsTemplate,
} from './storyboard-commands.js';
import { applySpatialCanvasCommand } from './spatial-canvas-commands.js';
import type { SpatialCanvasCommand } from './spatial-canvas-commands.js';
export type {
  SpatialCanvasCommand,
  SpatialCanvasEdgeStaleness,
  SpatialCanvasNodeStalenessReason,
  SpatialCanvasNodeStaleness,
  SpatialCanvasBoardStaleness,
} from './spatial-canvas-commands.js';
export {
  computeSpatialCanvasStaleness,
  buildDuplicateSpatialCanvasBoard,
} from './spatial-canvas-commands.js';

export type ObjectKind = VisualObjectV1['kind'];
export type ColorTarget =
  { readonly scope: 'output' } | { readonly scope: 'clip'; readonly clipId: string };
export type TransformProperties = VisualObjectTransformV1;
export type VisualObject = VisualObjectV1;
export interface PropertyDescriptor {
  readonly key: keyof TransformProperties;
  readonly label: string;
  readonly kind: 'number' | 'crop';
  readonly min?: number;
  readonly max?: number;
  readonly multiEditPolicy: 'shared' | 'relative';
}
export const VISUAL_INSPECTOR: readonly PropertyDescriptor[] = [
  { key: 'x', label: 'Position X', kind: 'number', multiEditPolicy: 'relative' },
  { key: 'y', label: 'Position Y', kind: 'number', multiEditPolicy: 'relative' },
  { key: 'scaleX', label: 'Scale X', kind: 'number', min: 0.001, multiEditPolicy: 'relative' },
  { key: 'scaleY', label: 'Scale Y', kind: 'number', min: 0.001, multiEditPolicy: 'relative' },
  { key: 'rotationDeg', label: 'Rotation', kind: 'number', multiEditPolicy: 'relative' },
  { key: 'opacity', label: 'Opacity', kind: 'number', min: 0, max: 1, multiEditPolicy: 'shared' },
  { key: 'crop', label: 'Crop', kind: 'crop', multiEditPolicy: 'relative' },
];
export function sharedValue<T>(values: readonly T[]): T | undefined {
  return values.length > 0 && values.every((value) => Object.is(value, values[0]))
    ? values[0]
    : undefined;
}

export function setVisualProperty(
  objects: readonly VisualObject[],
  ids: readonly string[],
  key: Exclude<keyof TransformProperties, 'crop'>,
  value: number,
): readonly VisualObject[] {
  if (!Number.isFinite(value)) throw new RangeError(`property ${key} must be finite`);
  if (key === 'opacity' && (value < 0 || value > 1))
    throw new RangeError('opacity must be in [0, 1]');
  if ((key === 'scaleX' || key === 'scaleY') && value <= 0)
    throw new RangeError('scale must be positive');
  const selected = new Set(ids);
  return objects.map((object) =>
    selected.has(object.id)
      ? { ...object, transform: { ...object.transform, [key]: value } }
      : object,
  );
}

/**
 * The numbers one `object.setTransformProperty` writes. The anchor point is
 * not one of them: it is written with the rest of a Monitor gesture (T-M05b).
 */
export type NumericTransformProperty = Exclude<
  keyof TransformProperties,
  'crop' | 'anchorX' | 'anchorY'
>;
type _VisualObjectCommand =
  | {
      /** Registers a completed generation result and its reproducibility record. */
      readonly type: 'asset.registerGenerated';
      readonly payload: {
        readonly asset: AssetRecordV1 & {
          readonly generationProvenance: NonNullable<AssetRecordV1['generationProvenance']>;
        };
      };
    }
  | {
      /** Removes only a generated project reference; provider spend is not reversible. */
      readonly type: 'asset.unregisterGenerated';
      readonly payload: { readonly assetId: string };
    }
  | {
      readonly type: 'object.setTransformProperty';
      readonly payload: {
        readonly objectId: string;
        readonly key: NumericTransformProperty;
        readonly value: number;
      };
    }
  | {
      readonly type: 'object.setCrop';
      readonly payload: { readonly objectId: string; readonly crop: TransformProperties['crop'] };
    }
  | { readonly type: 'marker.add'; readonly payload: { readonly marker: MarkerV1 } }
  | { readonly type: 'marker.remove'; readonly payload: { readonly markerId: string } }
  | {
      /** Sets or clears a composition's depth-only 2.5D camera (§20.3, ADR-0015). */
      readonly type: 'composition.setActiveCamera';
      readonly payload: { readonly compositionId: string; readonly cameraId?: string };
    }
  | {
      /** Adds a new `kind: 'camera'` object (ADR-0015, WP-10.2). */
      readonly type: 'camera.create';
      readonly payload: { readonly object: VisualObjectV1 };
    }
  | {
      /** Removes a camera object; rejected while it is still referenced (active camera or parent). */
      readonly type: 'camera.remove';
      readonly payload: { readonly objectId: string };
    }
  | {
      readonly type: 'camera.setFieldOfView';
      readonly payload: { readonly objectId: string; readonly fieldOfViewDeg: number };
    }
  | {
      /** Adds a `kind: 'html-scene'` object referencing a scene package (P04). */
      readonly type: 'htmlScene.create';
      readonly payload: { readonly object: VisualObjectV1 };
    }
  | {
      readonly type: 'htmlScene.remove';
      readonly payload: { readonly objectId: string };
    }
  | {
      /** Adds a `kind: 'image'` sticker / overlay object (P15). */
      readonly type: 'image.create';
      readonly payload: { readonly object: VisualObjectV1 };
    }
  | {
      readonly type: 'image.remove';
      readonly payload: { readonly objectId: string };
    }
  | CaptionCommand
  | MotionCommand
  | AddEffectCommand
  | RemoveEffectCommand
  | ReorderEffectCommand
  | ToggleEffectCommand
  | SetEffectParamCommand
  | ClearEffectsCommand
  | ReplaceEffectCommand
  | PropertyAnimationCommand
  | StoryboardCommand
  | SpatialCanvasCommand
  | ColorCommand;
export type ColorCommand = {
  readonly type: 'color.setGrade';
  readonly payload: {
    readonly target: ColorTarget;
    readonly grade?: ColorGradeV2;
  };
};
export type VisualObjectCommand = _VisualObjectCommand;
export interface VisualObjectApplyResult {
  readonly objects: readonly VisualObject[];
  readonly inverse: Extract<VisualObjectCommand, { readonly type: 'object.setTransformProperty' }>;
}

export interface VisualObjectProjectApplyResult {
  readonly project: JoyProjectV1;
  readonly inverse: VisualObjectCommand;
}

export interface VisualObjectTransactionRecord {
  readonly transaction: VisualObjectTransaction;
  /** Inverses are ordered for a direct undo replay. */
  readonly inverses: VisualObjectTransaction;
}

/** Applies a visual-object command to the durable v1 project document. */
export function applyVisualObjectProjectCommand(
  project: JoyProjectV1,
  command: VisualObjectCommand,
): VisualObjectProjectApplyResult {
  switch (command.type) {
    case 'storyboard.card.edit':
    case 'storyboard.card.insert':
    case 'storyboard.card.remove':
    case 'storyboard.cards.reorder':
    case 'storyboard.board.replace':
      return applyStoryboardCommand(project, command);
    case 'spatialCanvas.board.create':
    case 'spatialCanvas.board.remove':
    case 'spatialCanvas.board.setActive':
    case 'spatialCanvas.board.rename':
    case 'spatialCanvas.board.setViewport':
    case 'spatialCanvas.board.duplicate':
    case 'spatialCanvas.board.replace':
    case 'spatialCanvas.node.upsert':
    case 'spatialCanvas.node.remove':
    case 'spatialCanvas.node.restore':
    case 'spatialCanvas.edge.connect':
    case 'spatialCanvas.edge.disconnect':
    case 'spatialCanvas.edge.sync':
    case 'spatialCanvas.group.upsert':
    case 'spatialCanvas.group.remove':
      return applySpatialCanvasCommand(project, command);
    case 'caption.setSegmentText':
    case 'caption.setSegmentTiming':
    case 'caption.setWordTiming':
    case 'caption.addSegment':
    case 'caption.removeSegment':
    case 'caption.setStyle':
    case 'caption.setClipStyle':
    case 'caption.replaceDocument':
      return applyCaptionProjectCommand(project, command);
    case 'object.replaceAnimation':
    case 'object.setParent':
    case 'object.setExpression':
    case 'object.setSpatialPath':
    case 'effect.add':
    case 'effect.remove':
    case 'effect.reorder':
    case 'effect.toggle':
    case 'effect.setParam':
    case 'effect.replaceAnimation':
    case 'effect.clearAll':
    case 'effect.replaceAll':
    case 'effect.replace':
      return applyMotionProjectCommand(project, command);
    case 'propertyAnimation.replace':
    case 'propertyAnimation.enable':
    case 'propertyAnimation.disable':
    case 'propertyAnimation.setKey':
    case 'propertyAnimation.removeKey':
    case 'propertyAnimation.restoreState':
      return applyPropertyAnimationCommand(project, command);
    default:
      break;
  }
  if (command.type === 'asset.registerGenerated') {
    const { asset } = command.payload;
    if (project.assets[asset.id] !== undefined)
      throw new RangeError(`asset "${asset.id}" already exists`);
    if (asset.generationProvenance.generatedAssetId !== asset.id)
      throw new RangeError('generated asset id must match its provenance');
    return {
      project: { ...project, assets: { ...project.assets, [asset.id]: asset } },
      inverse: { type: 'asset.unregisterGenerated', payload: { assetId: asset.id } },
    };
  }
  if (command.type === 'color.setGrade') {
    const { target, grade } = command.payload;
    const previous =
      target.scope === 'output' ? project.colorGrade : project.clipColorGrades?.[target.clipId];
    let previousV2: ColorGradeV2 | undefined;
    if (previous !== undefined && 'version' in previous) previousV2 = previous;
    else if (previous !== undefined) {
      const identity = createIdentityColorGrade();
      previousV2 = {
        ...identity,
        wheels: {
          ...identity.wheels!,
          lift: { ...identity.wheels!.lift, master: previous.lift },
          gamma: { ...identity.wheels!.gamma, master: previous.gamma - 1 },
          gain: { ...identity.wheels!.gain, master: previous.gain - 1 },
        },
        adjust: { ...identity.adjust!, saturation: previous.saturation },
      };
    }
    if (target.scope === 'clip') {
      // The video clips live in the timeline project, not in this one (its root composition holds no
      // video tracks), so a clip id cannot be checked here: it comes from the timeline selection.
      if (target.clipId.length === 0) throw new RangeError('clip id must not be empty');
      const clipColorGrades = { ...(project.clipColorGrades ?? {}) };
      if (grade === undefined) delete clipColorGrades[target.clipId];
      else clipColorGrades[target.clipId] = grade;
      const nextProject = { ...project };
      if (Object.keys(clipColorGrades).length === 0) delete nextProject.clipColorGrades;
      else nextProject.clipColorGrades = clipColorGrades;
      return {
        project: nextProject,
        inverse: {
          type: 'color.setGrade',
          payload: { target, ...(previousV2 === undefined ? {} : { grade: previousV2 }) },
        },
      };
    }
    const nextProject = { ...project };
    if (grade === undefined) delete nextProject.colorGrade;
    else nextProject.colorGrade = grade;
    return {
      project: nextProject,
      inverse: {
        type: 'color.setGrade',
        payload: { target, ...(previousV2 === undefined ? {} : { grade: previousV2 }) },
      },
    };
  }
  if (command.type === 'asset.unregisterGenerated') {
    const asset = project.assets[command.payload.assetId];
    if (asset === undefined) throw new RangeError(`unknown asset "${command.payload.assetId}"`);
    if (asset.generationProvenance === undefined)
      throw new RangeError(`asset "${command.payload.assetId}" is not generated`);
    if (
      Object.values(project.visualObjects).some(
        (object) => object.kind === 'image' && object.assetId === asset.id,
      )
    ) {
      throw new RangeError(`generated asset "${asset.id}" is still referenced`);
    }
    const assets = { ...project.assets };
    delete assets[asset.id];
    return {
      project: { ...project, assets },
      inverse: {
        type: 'asset.registerGenerated',
        payload: { asset: { ...asset, generationProvenance: asset.generationProvenance } },
      },
    };
  }
  if (command.type === 'marker.add') {
    if (project.markers.some((marker) => marker.id === command.payload.marker.id))
      throw new RangeError(`marker "${command.payload.marker.id}" already exists`);
    return {
      project: { ...project, markers: [...project.markers, command.payload.marker] },
      inverse: { type: 'marker.remove', payload: { markerId: command.payload.marker.id } },
    };
  }
  if (command.type === 'marker.remove') {
    const marker = project.markers.find((item) => item.id === command.payload.markerId);
    if (marker === undefined) throw new RangeError(`unknown marker "${command.payload.markerId}"`);
    return {
      project: {
        ...project,
        markers: project.markers.filter((item) => item.id !== command.payload.markerId),
      },
      inverse: { type: 'marker.add', payload: { marker } },
    };
  }
  if (command.type === 'composition.setActiveCamera') {
    const { compositionId, cameraId } = command.payload;
    const composition = project.compositions[compositionId];
    if (composition === undefined) throw new RangeError(`unknown composition "${compositionId}"`);
    if (cameraId !== undefined) {
      const camera = project.visualObjects[cameraId];
      if (camera === undefined) throw new RangeError(`unknown camera "${cameraId}"`);
      if (camera.kind !== 'camera') throw new RangeError(`object "${cameraId}" is not a camera`);
    }
    const previous = composition.activeCameraId;
    const nextComposition = { ...composition };
    if (cameraId === undefined) delete nextComposition.activeCameraId;
    else nextComposition.activeCameraId = cameraId;
    return {
      project: {
        ...project,
        compositions: { ...project.compositions, [compositionId]: nextComposition },
      },
      inverse: {
        type: 'composition.setActiveCamera',
        payload: previous === undefined ? { compositionId } : { compositionId, cameraId: previous },
      },
    };
  }
  if (command.type === 'camera.create') {
    const { object } = command.payload;
    if (object.kind !== 'camera')
      throw new RangeError('camera.create requires a camera-kind object');
    if (project.visualObjects[object.id] !== undefined)
      throw new RangeError(`visual object "${object.id}" already exists`);
    return {
      project: {
        ...project,
        visualObjects: { ...project.visualObjects, [object.id]: object },
      },
      inverse: { type: 'camera.remove', payload: { objectId: object.id } },
    };
  }
  if (command.type === 'camera.remove') {
    const { objectId } = command.payload;
    const camera = project.visualObjects[objectId];
    if (camera === undefined) throw new RangeError(`unknown visual object "${objectId}"`);
    if (camera.kind !== 'camera') throw new RangeError(`object "${objectId}" is not a camera`);
    const activeIn = Object.values(project.compositions).find(
      (composition) => composition.activeCameraId === objectId,
    );
    if (activeIn !== undefined)
      throw new RangeError(
        `camera "${objectId}" is still the active camera of composition "${activeIn.id}"`,
      );
    const parentOf = Object.values(project.visualObjects).find(
      (candidate) => candidate.parentId === objectId,
    );
    if (parentOf !== undefined)
      throw new RangeError(`camera "${objectId}" is still the parent of "${parentOf.id}"`);
    const remaining = { ...project.visualObjects };
    delete remaining[objectId];
    return {
      project: { ...project, visualObjects: remaining },
      inverse: { type: 'camera.create', payload: { object: camera } },
    };
  }
  if (command.type === 'camera.setFieldOfView') {
    const { objectId, fieldOfViewDeg } = command.payload;
    const camera = project.visualObjects[objectId];
    if (camera === undefined) throw new RangeError(`unknown visual object "${objectId}"`);
    if (camera.kind !== 'camera' || camera.camera === undefined)
      throw new RangeError(`object "${objectId}" is not a camera`);
    if (!Number.isFinite(fieldOfViewDeg) || fieldOfViewDeg <= 0 || fieldOfViewDeg > 170)
      throw new RangeError('fieldOfViewDeg must be in (0, 170]');
    const previousFov = camera.camera.fieldOfViewDeg;
    return {
      project: {
        ...project,
        visualObjects: {
          ...project.visualObjects,
          [objectId]: { ...camera, camera: { fieldOfViewDeg } },
        },
      },
      inverse: {
        type: 'camera.setFieldOfView',
        payload: { objectId, fieldOfViewDeg: previousFov },
      },
    };
  }
  if (command.type === 'htmlScene.create') {
    const { object } = command.payload;
    if (object.kind !== 'html-scene')
      throw new RangeError('htmlScene.create requires an html-scene-kind object');
    if (typeof object.scenePackageId !== 'string' || object.scenePackageId.length === 0)
      throw new RangeError('htmlScene.create requires scenePackageId');
    if (project.visualObjects[object.id] !== undefined)
      throw new RangeError(`visual object "${object.id}" already exists`);
    return {
      project: {
        ...project,
        visualObjects: { ...project.visualObjects, [object.id]: object },
      },
      inverse: { type: 'htmlScene.remove', payload: { objectId: object.id } },
    };
  }
  if (command.type === 'htmlScene.remove') {
    const { objectId } = command.payload;
    const scene = project.visualObjects[objectId];
    if (scene === undefined) throw new RangeError(`unknown visual object "${objectId}"`);
    if (scene.kind !== 'html-scene')
      throw new RangeError(`object "${objectId}" is not an html-scene`);
    const parentOf = Object.values(project.visualObjects).find(
      (candidate) => candidate.parentId === objectId,
    );
    if (parentOf !== undefined)
      throw new RangeError(`html-scene "${objectId}" is still the parent of "${parentOf.id}"`);
    const remaining = { ...project.visualObjects };
    delete remaining[objectId];
    return {
      project: { ...project, visualObjects: remaining },
      inverse: { type: 'htmlScene.create', payload: { object: scene } },
    };
  }
  if (command.type === 'image.create') {
    const { object } = command.payload;
    if (object.kind !== 'image') throw new RangeError('image.create requires an image-kind object');
    if (typeof object.assetId !== 'string' || object.assetId.length === 0)
      throw new RangeError('image.create requires assetId');
    if (project.visualObjects[object.id] !== undefined)
      throw new RangeError(`visual object "${object.id}" already exists`);
    return {
      project: {
        ...project,
        visualObjects: { ...project.visualObjects, [object.id]: object },
        assets: {
          ...project.assets,
          [object.assetId]: project.assets[object.assetId] ?? {
            id: object.assetId,
            kind: 'image',
            displayName: object.assetId,
          },
        },
      },
      inverse: { type: 'image.remove', payload: { objectId: object.id } },
    };
  }
  if (command.type === 'image.remove') {
    const { objectId } = command.payload;
    const image = project.visualObjects[objectId];
    if (image === undefined) throw new RangeError(`unknown visual object "${objectId}"`);
    if (image.kind !== 'image') throw new RangeError(`object "${objectId}" is not an image`);
    const parentOf = Object.values(project.visualObjects).find(
      (candidate) => candidate.parentId === objectId,
    );
    if (parentOf !== undefined)
      throw new RangeError(`image "${objectId}" is still the parent of "${parentOf.id}"`);
    const remaining = { ...project.visualObjects };
    delete remaining[objectId];
    return {
      project: { ...project, visualObjects: remaining },
      inverse: { type: 'image.create', payload: { object: image } },
    };
  }
  const object = project.visualObjects[command.payload.objectId];
  if (object === undefined)
    throw new RangeError(`unknown visual object ${command.payload.objectId}`);
  if (command.type === 'object.setCrop') {
    const crop = command.payload.crop;
    if (![crop.left, crop.top, crop.right, crop.bottom].every(Number.isFinite))
      throw new RangeError('crop edges must be finite');
    return {
      project: {
        ...project,
        visualObjects: {
          ...project.visualObjects,
          [object.id]: { ...object, transform: { ...object.transform, crop } },
        },
      },
      inverse: {
        type: 'object.setCrop',
        payload: { objectId: object.id, crop: object.transform.crop },
      },
    };
  }
  const applied = applyVisualObjectCommand([object], command);
  return {
    project: {
      ...project,
      visualObjects: { ...project.visualObjects, [object.id]: applied.objects[0]! },
    },
    inverse: applied.inverse,
  };
}

/** Applies an all-or-nothing transaction to the durable v1 project document. */
export function applyVisualObjectProjectTransaction(
  project: JoyProjectV1,
  transaction: VisualObjectTransaction,
): JoyProjectV1 {
  if (transaction.commands.length === 0) throw new RangeError('object transaction cannot be empty');
  let next = project;
  for (const command of transaction.commands)
    next = applyVisualObjectProjectCommand(next, command).project;
  return next;
}

/** Applies a durable transaction and captures its pre-state inverses for history. */
export function applyVisualObjectProjectTransactionWithRecord(
  project: JoyProjectV1,
  transaction: VisualObjectTransaction,
): { readonly project: JoyProjectV1; readonly record: VisualObjectTransactionRecord } {
  if (transaction.commands.length === 0) throw new RangeError('object transaction cannot be empty');
  let next = project;
  const inverses: VisualObjectCommand[] = [];
  for (const command of transaction.commands) {
    const result = applyVisualObjectProjectCommand(next, command);
    next = result.project;
    inverses.unshift(result.inverse);
  }
  return {
    project: next,
    record: {
      transaction,
      inverses: { label: `Undo ${transaction.label}`, commands: inverses },
    },
  };
}

/** Linear undo/redo for durable visual-object Inspector edits. */
export class VisualObjectProjectHistory {
  #present: JoyProjectV1;
  readonly #undo: VisualObjectTransactionRecord[] = [];
  readonly #redo: VisualObjectTransactionRecord[] = [];

  constructor(initial: JoyProjectV1) {
    this.#present = initial;
  }

  get present(): JoyProjectV1 {
    return this.#present;
  }

  get canUndo(): boolean {
    return this.#undo.length > 0;
  }

  get canRedo(): boolean {
    return this.#redo.length > 0;
  }

  /** Label of the transaction that undo would revert. */
  get undoLabel(): string | undefined {
    return this.#undo[this.#undo.length - 1]?.transaction.label;
  }

  /** Label of the transaction that redo would re-apply. */
  get redoLabel(): string | undefined {
    return this.#redo[this.#redo.length - 1]?.transaction.label;
  }

  /** Returns a copy of the undo stack (newest first, most recent at index 0). */
  get undoRecords(): readonly VisualObjectTransactionRecord[] {
    return [...this.#undo].reverse();
  }

  /** Returns a copy of the redo stack (newest first, most recent at index 0). */
  get redoRecords(): readonly VisualObjectTransactionRecord[] {
    return [...this.#redo].reverse();
  }

  /** Number of undo entries currently retained. */
  get undoCount(): number {
    return this.#undo.length;
  }

  /** Drops the oldest undo entry when an outer session bounds history depth. */
  evictOldestUndo(): void {
    this.#undo.shift();
  }

  apply(transaction: VisualObjectTransaction): JoyProjectV1 {
    const result = applyVisualObjectProjectTransactionWithRecord(this.#present, transaction);
    this.#present = result.project;
    this.#undo.push(result.record);
    this.#redo.length = 0;
    return this.#present;
  }

  /** Direct document replace for pro-tool panels (audio/color/effects) — not undoable. */
  replacePresent(next: JoyProjectV1): JoyProjectV1 {
    this.#present = next;
    return this.#present;
  }

  undo(): { readonly project: JoyProjectV1; readonly transaction: VisualObjectTransaction } {
    const record = this.#undo.at(-1);
    if (record === undefined) throw new RangeError('nothing to undo');
    const next = applyVisualObjectProjectTransaction(this.#present, record.inverses);
    this.#undo.pop();
    this.#present = next;
    this.#redo.push(record);
    return { project: this.#present, transaction: record.inverses };
  }

  redo(): { readonly project: JoyProjectV1; readonly transaction: VisualObjectTransaction } {
    const record = this.#redo.at(-1);
    if (record === undefined) throw new RangeError('nothing to redo');
    const next = applyVisualObjectProjectTransaction(this.#present, record.transaction);
    this.#redo.pop();
    this.#present = next;
    this.#undo.push(record);
    return { project: this.#present, transaction: record.transaction };
  }
}
/** Durable object mutation with an inverse captured from pre-state. */
export function applyVisualObjectCommand(
  objects: readonly VisualObject[],
  command: Extract<VisualObjectCommand, { readonly type: 'object.setTransformProperty' }>,
): VisualObjectApplyResult {
  const object = objects.find((item) => item.id === command.payload.objectId);
  if (object === undefined)
    throw new RangeError(`unknown visual object ${command.payload.objectId}`);
  // positionZ is optional (default 0, ADR-0015); every other channel is always present.
  const previous = object.transform[command.payload.key] ?? 0;
  return {
    objects: setVisualProperty(objects, [object.id], command.payload.key, command.payload.value),
    inverse: {
      type: 'object.setTransformProperty',
      payload: { objectId: object.id, key: command.payload.key, value: previous },
    },
  };
}

export interface VisualObjectProject {
  readonly schemaVersion: 1;
  readonly id: string;
  readonly objects: readonly VisualObject[];
}
export interface VisualObjectTransaction {
  readonly label: string;
  readonly commands: readonly VisualObjectCommand[];
}
export function applyVisualObjectTransaction(
  project: VisualObjectProject,
  transaction: VisualObjectTransaction,
): VisualObjectProject {
  if (transaction.commands.length === 0) throw new RangeError('object transaction cannot be empty');
  let objects = project.objects;
  for (const command of transaction.commands) {
    if (command.type !== 'object.setTransformProperty')
      throw new RangeError('legacy object collections support numeric transform commands only');
    objects = applyVisualObjectCommand(objects, command).objects;
  }
  return { ...project, objects };
}
export function validateVisualObjectProject(
  project: VisualObjectProject,
): readonly { readonly code: string; readonly message: string }[] {
  if (project.id.length === 0)
    return [{ code: 'OBJECT_PROJECT_ID', message: 'project id is required' }];
  if (new Set(project.objects.map((object) => object.id)).size !== project.objects.length)
    return [{ code: 'OBJECT_PROJECT_DUPLICATE', message: 'object ids must be unique' }];
  return [];
}

// ---------------------------------------------------------------------------
// WP34-03 executable property coverage manifest.
// ---------------------------------------------------------------------------
export type {
  AnimationValueKindV2,
  CoverageClassification,
  AnimationPolicy,
  CoverageBinding,
  CoverageEntry,
  PropertyCoverageReport,
  PropertyCoverageReportEntry,
} from './property-coverage.js';
export {
  COVERAGE_CLASSIFICATIONS,
  PROPERTY_INVENTORY,
  OWNER_TIME_DOMAINS,
  PROPERTY_COVERAGE,
  listPropertyCoverage,
  findPropertyCoverage,
  assertPropertyCoverageComplete,
  buildPropertyCoverageReport,
} from './property-coverage.js';

export type {
  PropertyAnimationKey,
  PropertyAnimationCommand,
  PropertyAnimationApplyResult,
} from './property-animation-commands.js';
export { applyPropertyAnimationCommand } from './property-animation-commands.js';
export type {
  LegacyPropertyAnimation,
  LegacyPropertyAnimationAdapter,
  LegacyPropertyMigration,
} from './legacy-property-animation.js';
export {
  legacyPropertyAnimationAdapter,
  migrateLegacyPropertyOnFirstV2Edit,
  readLegacyPropertyAnimation,
  restoreLegacyPropertyAnimation,
  writeLegacyPropertyAnimation,
} from './legacy-property-animation.js';
export type {
  PropertyAnimationOwner,
  PropertyAnimationOwnerClone,
} from './property-animation-lifecycle.js';
export {
  clipPropertyAnimationOwners,
  clonePropertyAnimations,
  duplicateClipPropertyAnimations,
  removeClipPropertyAnimations,
  removePropertyAnimations,
  restoreClipPropertyAnimations,
  shiftCompositionPropertyAnimations,
  snapshotClipPropertyAnimations,
  splitClipPropertyAnimations,
  benchmarkScalarChannelSampling,
} from './property-animation-lifecycle.js';
export type { ScalarSamplingBenchmark } from './property-animation-lifecycle.js';

export {
  VisualTransformAnimationError,
  isVisualTransformAnimationProperty,
  isVisualTransformAnimationAuthority,
  visualTransformAnimationAuthoritiesEqual,
  resolveVisualTransformAnimation,
  sampleVisualTransformAnimation,
  compileVisualTransformAnimationEdit,
} from './visual-transform-animation.js';
export type {
  VisualTransformAnimationProperty,
  VisualTransformAnimationErrorCode,
  VisualTransformAnimationAuthority,
  ResolvedVisualTransformAnimation,
  VisualTransformAnimationEdit,
  CompiledVisualTransformAnimationEdit,
} from './visual-transform-animation.js';

export {
  assertVisualObjectOwnerLocks,
  visualObjectOwnerTracks,
  VisualObjectOwnerLockError,
} from './visual-object-owner-locks.js';
export type {
  VisualObjectOwnerDocuments,
  VisualObjectOwnerTrack,
} from './visual-object-owner-locks.js';
