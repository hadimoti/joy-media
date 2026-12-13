import { useEffect, useMemo, useState } from 'react';
import type { JoyProjectV1, SpikeProject } from '@joy-media/project-schema';
import {
  assertScene3dBindingsValid,
  isSyntheticScene3dAssetRecord,
} from '../export-media-readiness.js';
import { previewDimensions, type FixedPreviewQuality } from '../preview-quality.js';
import {
  Scene3dFrameSurfaceRenderer,
  type ProjectAssetBlobLoader,
  type RenderedSceneOccurrenceSurface,
} from '../scene-frame-surface.js';
import { flattenRootTimelineVideoClipsForFrameSampling } from '../timeline-nested-playback.js';

type Layer = Pick<RenderedSceneOccurrenceSurface, 'occurrence' | 'bitmapKey' | 'bitmap'>;
const EMPTY: readonly Layer[] = [];

export function useMonitorScenes(
  visualProject: JoyProjectV1,
  timelineProject: SpikeProject,
  timeUs: number,
  quality: FixedPreviewQuality,
  loadProjectAssetBlob: ProjectAssetBlobLoader,
  stickerTick: number,
  active: boolean,
) {
  const source = useMemo(() => {
    const composition = visualProject.compositions[visualProject.rootCompositionId];
    if (
      !composition ||
      (!Object.keys(visualProject.sceneClips ?? {}).length &&
        !Object.values(visualProject.assets).some(isSyntheticScene3dAssetRecord))
    )
      return;
    try {
      assertScene3dBindingsValid(
        visualProject,
        timelineProject,
        flattenRootTimelineVideoClipsForFrameSampling(timelineProject, visualProject, 'visual'),
      );
      return { renderer: new Scene3dFrameSurfaceRenderer(), composition };
    } catch (reason) {
      return { error: reason instanceof Error ? reason.message : String(reason) };
    }
  }, [visualProject, timelineProject]);
  useEffect(() => () => source?.renderer?.clear(), [source, loadProjectAssetBlob, stickerTick]);

  const request = useMemo(() => {
    if (!active || !source?.renderer) return;
    const { width, height } = source.composition;
    return {
      stickerTick,
      renderer: source.renderer,
      input: {
        visualProject,
        timelineProject,
        loadProjectAssetBlob,
        sample: { timeUs },
        ...previewDimensions(width, height, quality),
      },
    };
  }, [
    active,
    source,
    visualProject,
    timelineProject,
    loadProjectAssetBlob,
    timeUs,
    quality,
    stickerTick,
  ]);
  const [result, setResult] = useState<{
    request: NonNullable<typeof request>;
    layers: readonly Layer[];
    error?: string;
    rasterMs?: number;
  }>();
  useEffect(() => {
    if (!request) {
      setResult(undefined);
      return;
    }
    const controller = new AbortController();
    const { signal } = controller;
    let rasterMs = 0;
    void request.renderer
      .renderActiveOccurrences({
        ...request.input,
        signal,
        onRasterDuration: (duration) => {
          rasterMs += duration;
        },
      })
      .then(
        (surfaces) => {
          if (signal.aborted) return;
          // Only keep the current RGBA planes, never the duplicate raster buffers or geometry.
          setResult({
            request,
            rasterMs,
            layers: surfaces.map(({ occurrence, bitmapKey, bitmap }) => ({
              occurrence,
              bitmapKey,
              bitmap,
            })),
          });
        },
        (reason: unknown) => {
          if (!signal.aborted)
            setResult({
              request,
              layers: EMPTY,
              error: reason instanceof Error ? reason.message : String(reason),
            });
        },
      );
    return () => controller.abort();
  }, [request]);
  const current = result?.request === request ? result : undefined;
  return {
    layers: current?.layers ?? EMPTY,
    previous:
      request &&
      result &&
      request.renderer === result.request.renderer &&
      request.stickerTick === result.request.stickerTick &&
      request.input.loadProjectAssetBlob === result.request.input.loadProjectAssetBlob
        ? result.layers
        : EMPTY,
    rasterMs: current?.rasterMs ?? 0,
    pending: !!request && !current,
    error: source?.error ?? current?.error,
  };
}
