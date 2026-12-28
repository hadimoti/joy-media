/**
 * Hosts offscreen HTML-scene iframes and caches RGBA bitmaps for Pixi.
 */
import {
  createOpenFilmScenePreviewHost,
  createScenePreviewHost,
  defaultVariablesForScene,
  findFirstPartyScene,
  viewportForScene,
  type OpenFilmScenePreviewHost,
  type ScenePreviewHost,
  type SceneSurfaceBitmap,
} from '@joy-media/html-scene-runtime/browser';
import {
  sourceTimeAtVideoClipTime,
  type AgentHtmlSceneRecordV1,
  type TimeRemapV2,
  type VisualObjectV1,
} from '@joy-media/project-schema';

type SceneVariables = Readonly<Record<string, Readonly<Record<string, string | number | boolean>>>>;

interface ClipLike {
  readonly id: string;
  readonly assetId?: string | undefined;
  readonly startUs: number;
  readonly durationUs: number;
  readonly sourceInUs?: number | undefined;
  readonly playbackRate?: number | undefined;
  readonly reversed?: boolean | undefined;
  readonly timeRemap?: TimeRemapV2 | undefined;
  readonly speedCurve?: unknown;
}

interface CompositionLike {
  readonly tracks: readonly { readonly clips: readonly ClipLike[] }[];
}

interface UniversalTimelineItemLike {
  readonly id: string;
  readonly elementKind?: string | undefined;
  readonly startUs: number;
  readonly durationUs: number;
  readonly sourceInUs?: number | undefined;
  readonly playbackRate?: number | undefined;
  readonly reversed?: boolean | undefined;
  readonly timeRemap?: TimeRemapV2 | undefined;
  readonly speedCurve?: unknown;
  readonly source: { readonly kind: string; readonly id?: string | undefined };
}

/**
 * Resolves clip-local `sourceTimeUs` for every HTML scene visual object bound to
 * an active timeline clip at `timeUs`, falling back to `timeUs` when unbound.
 */
export function resolveHtmlSceneObjectTimesUs(
  visualProject: {
    readonly visualObjects: Readonly<Record<string, VisualObjectV1>>;
    readonly pluginData?: Readonly<Record<string, unknown>> | undefined;
    readonly compositions?: Readonly<Record<string, CompositionLike>> | undefined;
    readonly universalTimeline?:
      { readonly items?: readonly UniversalTimelineItemLike[] } | undefined;
  },
  timelineProject: {
    readonly rootCompositionId: string;
    readonly compositions: Readonly<Record<string, CompositionLike>>;
  },
  timeUs: number,
): Map<string, number> {
  const result = new Map<string, number>();
  const boundClipsByObject = new Map<string, string[]>();
  const addBinding = (objectId: string, clipId: string): void => {
    const existing = boundClipsByObject.get(objectId);
    if (existing !== undefined) {
      if (!existing.includes(clipId)) existing.push(clipId);
    } else {
      boundClipsByObject.set(objectId, [clipId]);
    }
  };
  const rawBindings = visualProject.pluginData?.['joy.clipObjects'];
  if (rawBindings !== null && typeof rawBindings === 'object' && !Array.isArray(rawBindings)) {
    for (const [clipId, candidate] of Object.entries(rawBindings as Record<string, unknown>)) {
      if (typeof candidate === 'string') addBinding(candidate, clipId);
    }
  }
  for (const item of visualProject.universalTimeline?.items ?? []) {
    if (item.source.kind === 'object' && typeof item.source.id === 'string') {
      addBinding(item.source.id, item.id);
    }
  }

  const rawElementKinds = visualProject.pluginData?.['joy.timelineElementKinds'];
  const elementKinds =
    rawElementKinds !== null &&
    typeof rawElementKinds === 'object' &&
    !Array.isArray(rawElementKinds)
      ? (rawElementKinds as Readonly<Record<string, unknown>>)
      : undefined;
  const isDedicatedHtmlSceneClip = (clip: {
    readonly id: string;
    readonly assetId?: string | undefined;
    readonly elementKind?: string | undefined;
    readonly source?: { readonly kind: string } | undefined;
  }): boolean =>
    clip.elementKind === 'html-scene' ||
    elementKinds?.[clip.id] === 'html-scene' ||
    (typeof clip.assetId === 'string' && clip.assetId.startsWith('html-scene:')) ||
    clip.source?.kind === 'object';

  type IndexedClipTiming = {
    readonly startUs: number;
    readonly durationUs: number;
    readonly sourceInUs: number;
    readonly playbackRate?: number;
    readonly reversed?: boolean;
    readonly timeRemap?: TimeRemapV2;
    readonly speedCurve?: unknown;
  };
  const clipIndex = new Map<string, IndexedClipTiming>();
  const indexClip = (clip: {
    readonly id: string;
    readonly assetId?: string | undefined;
    readonly elementKind?: string | undefined;
    readonly source?: { readonly kind: string } | undefined;
    readonly startUs: number;
    readonly durationUs: number;
    readonly sourceInUs?: number | undefined;
    readonly playbackRate?: number | undefined;
    readonly reversed?: boolean | undefined;
    readonly timeRemap?: TimeRemapV2 | undefined;
    readonly speedCurve?: unknown;
  }) => {
    if (clipIndex.has(clip.id)) return;
    clipIndex.set(clip.id, {
      startUs: clip.startUs,
      durationUs: clip.durationUs,
      sourceInUs: isDedicatedHtmlSceneClip(clip) ? (clip.sourceInUs ?? 0) : 0,
      ...(clip.playbackRate !== undefined ? { playbackRate: clip.playbackRate } : {}),
      ...(clip.reversed !== undefined ? { reversed: clip.reversed } : {}),
      ...(clip.timeRemap !== undefined ? { timeRemap: clip.timeRemap } : {}),
      ...(clip.speedCurve !== undefined ? { speedCurve: clip.speedCurve } : {}),
    });
  };
  const indexComposition = (composition: CompositionLike | undefined) => {
    if (!composition) return;
    for (const track of composition.tracks) {
      for (const clip of track.clips) indexClip(clip);
    }
  };
  // Restrict direct clip indexing to the root composition to avoid unmapped
  // nested-composition startUs collisions.
  indexComposition(timelineProject.compositions[timelineProject.rootCompositionId]);
  indexComposition(visualProject.compositions?.[timelineProject.rootCompositionId]);
  for (const item of visualProject.universalTimeline?.items ?? []) {
    indexClip(item);
  }

  const fallbackTimeUs = Math.max(0, Math.round(timeUs));
  for (const object of Object.values(visualProject.visualObjects)) {
    if (object.kind !== 'html-scene') continue;
    const boundClipIds = boundClipsByObject.get(object.id);
    let resolvedTimeUs: number | undefined;
    if (boundClipIds !== undefined) {
      for (const clipId of boundClipIds) {
        const clip = clipIndex.get(clipId);
        if (clip === undefined) continue;
        if (timeUs >= clip.startUs && timeUs < clip.startUs + clip.durationUs) {
          resolvedTimeUs = Math.max(0, Math.round(sourceTimeAtVideoClipTime(clip, timeUs)));
          break;
        }
      }
    }
    result.set(object.id, resolvedTimeUs ?? fallbackTimeUs);
  }
  return result;
}

function resolveOpenFilmEntryHtml(agentScene: AgentHtmlSceneRecordV1): string {
  return (
    agentScene.inlineFiles?.[agentScene.entryPath] ?? agentScene.inlineFiles?.['index.html'] ?? ''
  );
}

export type HtmlSceneBitmapMap = ReadonlyMap<string, SceneSurfaceBitmap>;

export interface HtmlSceneExportCaptureOptions {
  readonly width: number;
  readonly height: number;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  /** Current-frame RGBA budget, independent of project duration. */
  readonly maxFrameBytes?: number;
  readonly variables?: SceneVariables;
  /** Optional per-object occurrence-local timestamps (falls back to `timeUs`). */
  readonly objectTimesUs?: ReadonlyMap<string, number>;
  /** Optional project-owned freeform `openfilm-0.1` scene documents (`v1.2.1`). */
  readonly agentHtmlScenes?: Readonly<Record<string, AgentHtmlSceneRecordV1>> | undefined;
}

function waitForCapture<T>(
  operation: Promise<T>,
  signal: AbortSignal,
  timeoutMs: number,
): Promise<T> {
  return new Promise((resolve, reject) => {
    const aborted = () => {
      cleanup();
      reject(new DOMException('Export cancelled', 'AbortError'));
    };
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error('HTML scene export timed out'));
    }, timeoutMs);
    const cleanup = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', aborted);
    };
    signal.addEventListener('abort', aborted, { once: true });
    operation.then(
      (value) => {
        cleanup();
        resolve(value);
      },
      (error: unknown) => {
        cleanup();
        reject(error);
      },
    );
    if (signal.aborted) aborted();
  });
}

export class HtmlSceneSurfaceCache {
  readonly #hosts = new Map<
    string,
    { readonly host: ScenePreviewHost; readonly packageId: string }
  >();
  readonly #openFilmHosts = new Map<
    string,
    {
      readonly host: OpenFilmScenePreviewHost;
      readonly sceneId: string;
      readonly revision: number;
      readonly entryHtml: string;
    }
  >();
  readonly #bitmaps = new Map<string, SceneSurfaceBitmap>();
  #generation = 0;
  #activeCapture: AbortController | undefined;
  #capturedFrames = 0;
  #peakFrameBytes = 0;

  /** Owned RGBA only; browser/GPU allocations are not included. */
  exportMetrics(): {
    capturedFrames: number;
    retainedFrameBytes: number;
    peakFrameBytes: number;
    hosts: number;
  } {
    return {
      capturedFrames: this.#capturedFrames,
      retainedFrameBytes: [...this.#bitmaps.values()].reduce(
        (bytes, bitmap) => bytes + bitmap.data.byteLength,
        0,
      ),
      peakFrameBytes: this.#peakFrameBytes,
      hosts: this.#hosts.size + this.#openFilmHosts.size,
    };
  }

  bitmaps(): HtmlSceneBitmapMap {
    return this.#bitmaps;
  }

  async sync(
    objects: Readonly<Record<string, VisualObjectV1>>,
    timeUs: number,
    options?: {
      readonly pixelScale?: number | undefined;
      readonly variables?: SceneVariables;
      readonly objectTimesUs?: ReadonlyMap<string, number>;
      readonly agentHtmlScenes?: Readonly<Record<string, AgentHtmlSceneRecordV1>> | undefined;
    },
  ): Promise<HtmlSceneBitmapMap> {
    const generation = ++this.#generation;
    const htmlScenes = Object.values(objects).filter((object) => object.kind === 'html-scene');
    const liveIds = new Set(htmlScenes.map((object) => object.id));

    for (const [id, entry] of this.#hosts) {
      if (!liveIds.has(id)) {
        entry.host.destroy();
        this.#hosts.delete(id);
        this.#bitmaps.delete(id);
      }
    }
    for (const [id, entry] of this.#openFilmHosts) {
      if (!liveIds.has(id)) {
        entry.host.destroy();
        this.#openFilmHosts.delete(id);
        this.#bitmaps.delete(id);
      }
    }

    await Promise.all(
      htmlScenes.map(async (object) => {
        const sampleTimeUs = options?.objectTimesUs?.get(object.id) ?? timeUs;
        if (object.agentSceneId !== undefined) {
          const agentScene = options?.agentHtmlScenes?.[object.agentSceneId];
          if (agentScene === undefined) return;
          const legacyEntry = this.#hosts.get(object.id);
          if (legacyEntry !== undefined) {
            legacyEntry.host.destroy();
            this.#hosts.delete(object.id);
          }
          const entryHtml = resolveOpenFilmEntryHtml(agentScene);
          let entry = this.#openFilmHosts.get(object.id);
          if (
            entry === undefined ||
            entry.sceneId !== agentScene.id ||
            entry.revision !== agentScene.contentRevision ||
            entry.entryHtml !== entryHtml
          ) {
            entry?.host.destroy();
            const host = createOpenFilmScenePreviewHost({
              instanceId: object.id,
              scene: agentScene,
            });
            entry = {
              host,
              sceneId: agentScene.id,
              revision: agentScene.contentRevision,
              entryHtml,
            };
            this.#openFilmHosts.set(object.id, entry);
          }
          try {
            await entry.host.ready;
          } catch {
            if (this.#openFilmHosts.get(object.id) === entry) {
              this.#openFilmHosts.delete(object.id);
            }
            entry.host.destroy();
            return;
          }
          if (generation !== this.#generation) return;
          entry.host.update(sampleTimeUs, object.domOverrides, 'scrub');
          const viewport = { width: agentScene.width, height: agentScene.height };
          const requested = options?.pixelScale;
          const transform = object.transform;
          const objectScale = Math.max(
            Math.abs(transform?.scaleX ?? 1),
            Math.abs(transform?.scaleY ?? 1),
          );
          const density =
            requested === undefined || !Number.isFinite(requested) || requested <= 0
              ? 0.25
              : requested * (Number.isFinite(objectScale) && objectScale > 0 ? objectScale : 1);
          const memoryScale = Math.sqrt(
            (64 * 1024 * 1024) / (4 * htmlScenes.length * viewport.width * viewport.height),
          );
          const scale = Math.min(
            density,
            1.5,
            3072 / Math.max(viewport.width, viewport.height),
            memoryScale,
          );
          const width = Math.max(1, Math.floor(viewport.width * scale));
          const height = Math.max(1, Math.floor(viewport.height * scale));
          try {
            const bitmap = await entry.host.capture(width, height);
            if (generation !== this.#generation) return;
            this.#bitmaps.set(object.id, bitmap);
          } catch {
            // Keep last good frame; failure is non-fatal for Monitor paint.
          }
          return;
        }
        const packageId = object.scenePackageId;
        if (packageId === undefined) return;
        const scene = findFirstPartyScene(packageId);
        if (scene === undefined) return;
        const openFilmEntry = this.#openFilmHosts.get(object.id);
        if (openFilmEntry !== undefined) {
          openFilmEntry.host.destroy();
          this.#openFilmHosts.delete(object.id);
        }
        let entry = this.#hosts.get(object.id);
        if (entry === undefined || entry.packageId !== packageId) {
          entry?.host.destroy();
          const host = createScenePreviewHost({ instanceId: object.id, scene });
          entry = { host, packageId };
          this.#hosts.set(object.id, entry);
        }
        try {
          await entry.host.ready;
        } catch {
          if (this.#hosts.get(object.id) === entry) {
            this.#hosts.delete(object.id);
          }
          entry.host.destroy();
          return;
        }
        if (generation !== this.#generation) return;
        const variables = {
          ...defaultVariablesForScene(packageId),
          ...options?.variables?.[object.id],
        };
        entry.host.update(sampleTimeUs, variables);
        const viewport = viewportForScene(packageId);
        // The Monitor requests its active quality at the displayed physical density.
        // Callers without a valid density request retain quarter-size capture.
        const requested = options?.pixelScale;
        const transform = object.transform;
        const objectScale = Math.max(
          Math.abs(transform?.scaleX ?? 1),
          Math.abs(transform?.scaleY ?? 1),
        );
        const density =
          requested === undefined || !Number.isFinite(requested) || requested <= 0
            ? 0.25
            : requested * (Number.isFinite(objectScale) && objectScale > 0 ? objectScale : 1);
        const memoryScale = Math.sqrt(
          (64 * 1024 * 1024) / (4 * htmlScenes.length * viewport.width * viewport.height),
        );
        const scale = Math.min(
          density,
          1.5,
          3072 / Math.max(viewport.width, viewport.height),
          memoryScale,
        );
        const width = Math.max(1, Math.floor(viewport.width * scale));
        const height = Math.max(1, Math.floor(viewport.height * scale));
        try {
          const bitmap = await entry.host.capture(width, height);
          if (generation !== this.#generation) return;
          this.#bitmaps.set(object.id, bitmap);
        } catch {
          // Keep last good frame; failure is non-fatal for Monitor paint.
        }
      }),
    );

    return this.#bitmaps;
  }

  async captureFull(
    objects: Readonly<Record<string, VisualObjectV1>>,
    timeUs: number,
    options: HtmlSceneExportCaptureOptions,
  ): Promise<HtmlSceneBitmapMap> {
    if (this.#activeCapture !== undefined)
      throw new Error('HTML export capture is already in progress');
    const { width, height } = options;
    const timeoutMs = options.timeoutMs ?? 8_000;
    if (![width, height, timeoutMs].every((value) => Number.isSafeInteger(value) && value > 0))
      throw new RangeError('HTML export dimensions and timeout must be positive safe integers');
    const result = new Map<string, SceneSurfaceBitmap>();
    const htmlScenes = Object.values(objects).filter((object) => object.kind === 'html-scene');
    const frameBytes = width * height * 4 * htmlScenes.length;
    const budget = options.maxFrameBytes ?? 256 * 1024 * 1024;
    if (
      !Number.isSafeInteger(frameBytes) ||
      !Number.isSafeInteger(budget) ||
      budget < 1 ||
      frameBytes > budget
    )
      throw new RangeError('HTML scene export exceeds the current-frame RGBA memory budget');
    const controller = new AbortController();
    this.#activeCapture = controller;
    const abort = () => this.destroy();
    options.signal?.addEventListener('abort', abort, { once: true });
    if (options.signal?.aborted) abort();
    this.#generation += 1;
    // Release the previous frame before allocating this frame's surfaces.
    this.#bitmaps.clear();
    const liveIds = new Set(htmlScenes.map((object) => object.id));
    for (const [id, entry] of this.#hosts) {
      if (!liveIds.has(id)) {
        entry.host.destroy();
        this.#hosts.delete(id);
        this.#bitmaps.delete(id);
      }
    }
    for (const [id, entry] of this.#openFilmHosts) {
      if (!liveIds.has(id)) {
        entry.host.destroy();
        this.#openFilmHosts.delete(id);
        this.#bitmaps.delete(id);
      }
    }
    try {
      // Bound in-flight rasterization to one scene, not one burst per frame.
      for (const object of htmlScenes) {
        controller.signal.throwIfAborted();
        if (object.agentSceneId !== undefined) {
          const agentScene = options.agentHtmlScenes?.[object.agentSceneId];
          if (agentScene === undefined)
            throw new Error(`HTML scene ${object.id} has no available openfilm-0.1 scene document`);
          const legacyEntry = this.#hosts.get(object.id);
          if (legacyEntry !== undefined) {
            legacyEntry.host.destroy();
            this.#hosts.delete(object.id);
          }
          const entryHtml = resolveOpenFilmEntryHtml(agentScene);
          let entry = this.#openFilmHosts.get(object.id);
          if (
            entry === undefined ||
            entry.sceneId !== agentScene.id ||
            entry.revision !== agentScene.contentRevision ||
            entry.entryHtml !== entryHtml
          ) {
            entry?.host.destroy();
            const host = createOpenFilmScenePreviewHost({
              instanceId: `export-${object.id}`,
              scene: agentScene,
            });
            entry = {
              host,
              sceneId: agentScene.id,
              revision: agentScene.contentRevision,
              entryHtml,
            };
            this.#openFilmHosts.set(object.id, entry);
          }
          await waitForCapture(entry.host.ready, controller.signal, timeoutMs);
          controller.signal.throwIfAborted();
          const sampleTimeUs = options.objectTimesUs?.get(object.id) ?? timeUs;
          if (!entry.host.update(sampleTimeUs, object.domOverrides, 'render'))
            throw new Error(`HTML scene ${object.id} is suspended`);
          const bitmap = await waitForCapture(
            entry.host.capture(width, height, timeoutMs),
            controller.signal,
            timeoutMs,
          );
          controller.signal.throwIfAborted();
          if (
            bitmap.width !== width ||
            bitmap.height !== height ||
            bitmap.data.byteLength !== width * height * 4
          )
            throw new Error(
              `HTML scene ${object.id} returned an invalid target-resolution surface`,
            );
          result.set(object.id, bitmap);
          this.#bitmaps.set(object.id, bitmap);
          continue;
        }
        const packageId = object.scenePackageId;
        const scene = packageId === undefined ? undefined : findFirstPartyScene(packageId);
        if (scene === undefined || packageId === undefined)
          throw new Error(`HTML scene ${object.id} has no available scene package`);
        const openFilmEntry = this.#openFilmHosts.get(object.id);
        if (openFilmEntry !== undefined) {
          openFilmEntry.host.destroy();
          this.#openFilmHosts.delete(object.id);
        }
        let entry = this.#hosts.get(object.id);
        if (entry === undefined || entry.packageId !== packageId) {
          entry?.host.destroy();
          const host = createScenePreviewHost({ instanceId: `export-${object.id}`, scene });
          entry = { host, packageId };
          this.#hosts.set(object.id, entry);
        }
        await waitForCapture(entry.host.ready, controller.signal, timeoutMs);
        controller.signal.throwIfAborted();
        const sampleTimeUs = options.objectTimesUs?.get(object.id) ?? timeUs;
        if (
          !entry.host.update(sampleTimeUs, {
            ...defaultVariablesForScene(packageId),
            ...options.variables?.[object.id],
          })
        )
          throw new Error(`HTML scene ${object.id} is suspended`);
        const bitmap = await waitForCapture(
          entry.host.capture(width, height, timeoutMs),
          controller.signal,
          timeoutMs,
        );
        controller.signal.throwIfAborted();
        if (
          bitmap.width !== width ||
          bitmap.height !== height ||
          bitmap.data.byteLength !== width * height * 4
        )
          throw new Error(`HTML scene ${object.id} returned an invalid target-resolution surface`);
        result.set(object.id, bitmap);
        this.#bitmaps.set(object.id, bitmap);
      }
      this.#capturedFrames += 1;
      this.#peakFrameBytes = Math.max(this.#peakFrameBytes, frameBytes);
      return result;
    } catch (error) {
      result.clear();
      this.destroy();
      throw error;
    } finally {
      options.signal?.removeEventListener('abort', abort);
      this.#activeCapture = undefined;
    }
  }

  destroy(): void {
    this.#activeCapture?.abort();
    this.#generation += 1;
    for (const entry of this.#hosts.values()) entry.host.destroy();
    this.#hosts.clear();
    for (const entry of this.#openFilmHosts.values()) entry.host.destroy();
    this.#openFilmHosts.clear();
    this.#bitmaps.clear();
  }
}
