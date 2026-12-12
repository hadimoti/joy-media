import type { AssetRecordV1, JoyProjectV1, VisualObjectV1 } from '@joy-media/project-schema';
import type { AnimationDescriptorV1 } from '@joy-media/project-schema';
import { calculateMediaFitTransform } from './media-fit-transform.js';
import { bindClipToObject, writeClipMediaKind } from './sticker-bindings.js';

/** The id of the media controller object a clip is bound to after a media import or paste. */
export function mediaControllerIdFor(clipId: string): string {
  return `media-controller-${clipId}`;
}

export interface ImportedMediaAsset {
  readonly id: string;
  readonly kind: 'video' | 'audio' | 'image';
  readonly displayName: string;
  readonly sha256?: string;
  readonly bytes?: number;
  readonly descriptor?: {
    readonly mimeType?: string;
    readonly durationUs?: number;
    readonly width?: number;
    readonly height?: number;
    readonly animation?: AnimationDescriptorV1;
  };
  readonly generationProvenance?: AssetRecordV1['generationProvenance'];
}

export function projectWithImportedAsset(
  project: JoyProjectV1,
  asset: ImportedMediaAsset,
): JoyProjectV1 {
  const existing = project.assets[asset.id];
  const hasExplicitDescriptor =
    asset.descriptor !== undefined &&
    (asset.descriptor.mimeType !== undefined ||
      asset.descriptor.durationUs !== undefined ||
      asset.descriptor.width !== undefined ||
      asset.descriptor.height !== undefined ||
      asset.descriptor.animation !== undefined);
  return {
    ...project,
    assets: {
      ...project.assets,
      [asset.id]: {
        ...existing,
        id: asset.id,
        kind: asset.kind,
        displayName: asset.displayName,
        ...(asset.sha256 === undefined ? {} : { sha256: asset.sha256 }),
        ...(asset.bytes === undefined ? {} : { bytes: asset.bytes }),
        ...(!hasExplicitDescriptor
          ? {}
          : {
              descriptor: {
                ...existing?.descriptor,
                mimeType:
                  asset.descriptor?.mimeType ??
                  existing?.descriptor?.mimeType ??
                  'application/octet-stream',
                ...(asset.descriptor?.durationUs === undefined
                  ? {}
                  : { durationUs: asset.descriptor.durationUs }),
                ...(asset.descriptor?.width === undefined ? {} : { width: asset.descriptor.width }),
                ...(asset.descriptor?.height === undefined
                  ? {}
                  : { height: asset.descriptor.height }),
                ...(asset.descriptor?.animation === undefined
                  ? {}
                  : { animation: asset.descriptor.animation }),
              },
            }),
        ...(asset.generationProvenance === undefined
          ? {}
          : { generationProvenance: asset.generationProvenance }),
      },
    },
  };
}

/**
 * Adds or updates the persistent clip controller binding for a placed asset.
 * A paste passes the source controller as `template`: the fresh controller then
 * carries that object's transform, crop, opacity, effects and channels instead of
 * the default fit.
 */
export function bindMediaClipToProject(
  project: JoyProjectV1,
  asset: ImportedMediaAsset,
  clipId: string,
  /** The frame of the composition the clip was placed in: new media is fitted to it (T-D01). */
  frame?: { readonly width: number; readonly height: number },
  template?: VisualObjectV1,
): JoyProjectV1 {
  const importedProject = projectWithImportedAsset(project, asset);
  const controllerId = mediaControllerIdFor(clipId);
  const sourceWidth = asset.descriptor?.width;
  const sourceHeight = asset.descriptor?.height;
  const fitted =
    asset.kind === 'audio' ||
    frame === undefined ||
    sourceWidth === undefined ||
    sourceHeight === undefined
      ? undefined
      : calculateMediaFitTransform({
          sourceWidth,
          sourceHeight,
          frameWidth: frame.width,
          frameHeight: frame.height,
          mode: 'fit',
        });
  const existingController = importedProject.visualObjects[controllerId];
  if (existingController !== undefined) {
    return writeClipMediaKind(
      {
        ...importedProject,
        visualObjects: {
          ...importedProject.visualObjects,
          [controllerId]: { ...existingController, assetId: asset.id },
        },
      },
      clipId,
      asset.kind,
    );
  }

  const freshController: VisualObjectV1 =
    template === undefined
      ? {
          id: controllerId,
          // A picture is drawn by the Monitor only when its object is an image object.
          kind: asset.kind === 'image' ? 'image' : 'null',
          assetId: asset.id,
          transform: {
            x: fitted?.x ?? 0,
            y: fitted?.y ?? 0,
            scaleX: fitted?.scaleX ?? 1,
            scaleY: fitted?.scaleY ?? 1,
            rotationDeg: 0,
            opacity: 1,
            crop: { left: 0, top: 0, right: 0, bottom: 0 },
          },
        }
      : { ...template, id: controllerId, assetId: asset.id };
  return writeClipMediaKind(
    bindClipToObject(
      {
        ...importedProject,
        visualObjects: {
          ...importedProject.visualObjects,
          [controllerId]: freshController,
        },
      },
      clipId,
      controllerId,
    ),
    clipId,
    asset.kind,
  );
}
