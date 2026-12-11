import {
  SCENE_TEXTURE_SLOTS,
  validateSceneClipV1,
  validateSceneDocumentV1,
  type Composition,
  type JoyProjectV1,
  type Rational,
  type SceneClipV1,
  type SceneDocumentV1,
  type SpikeProject,
} from '@joy-media/project-schema';
import {
  evaluateNestedSceneClipAtRationalFrame,
  resolveSceneClipTimingAtRationalNumerator,
  type Rgba,
  type SceneClipAncestorWindowIR,
  type SceneClipTimingEvaluation,
} from '@joy-media/render-ir';
import type { HeadlessScene3DRenderResult, SceneTextureImage } from '@joy-media/renderer-headless';
import { Scene3DBindingError, classifyScene3dClipBinding } from './export-media-readiness.js';
import { readClipObjectMap } from './sticker-bindings.js';
import { hiddenClipIds } from './timeline-hidden-clips.js';
import { timelineEffectiveDurationUs } from './timeline-layout.js';
import { timelinePlaybackTracks } from './timeline-track-family.js';

export interface Scene3dBitmapSurface {
  readonly width: number;
  readonly height: number;
  readonly data: Uint8ClampedArray;
}

export interface ActiveSceneClipOccurrence {
  readonly occurrenceKey: string;
  readonly compositionPath: readonly string[];
  readonly clipId: string;
  readonly sceneId: string;
  readonly sceneClip: SceneClipV1;
  readonly scene: SceneDocumentV1;
  readonly objectId?: string;
  readonly compositionId: string;
  readonly trackId: string;
  readonly zIndex: number;
  readonly ancestors: readonly SceneClipAncestorWindowIR[];
  readonly timing: SceneClipTimingEvaluation;
}

export interface RenderedSceneOccurrenceSurface {
  readonly occurrence: ActiveSceneClipOccurrence;
  readonly bitmapKey: string;
  readonly bitmap: Scene3dBitmapSurface;
  readonly renderResult: HeadlessScene3DRenderResult;
}

export type SceneEvaluationSample =
  { readonly timeUs: number } | { readonly frameIndex: number; readonly frameRate: Rational };

export type ProjectAssetBlobLoader = (assetId: string) => Promise<Blob | undefined>;

const TRANSPARENT_LAYER_BG: Rgba = { r: 0, g: 0, b: 0, a: 0 };

function isPlainRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function rationalNumeratorAndFps(sample: SceneEvaluationSample): {
  readonly rootUsNum: bigint;
  readonly fpsNum: bigint;
  readonly frameIndex: number;
  readonly frameRate: Rational;
} {
  if ('timeUs' in sample) {
    if (!Number.isSafeInteger(sample.timeUs) || sample.timeUs < 0) {
      throw new RangeError(`Invalid scene evaluation timeUs ${sample.timeUs}`);
    }
    return {
      rootUsNum: BigInt(sample.timeUs) * 1_000_000n,
      fpsNum: 1_000_000n,
      frameIndex: sample.timeUs,
      frameRate: { num: 1_000_000, den: 1 },
    };
  }
  const { frameIndex, frameRate } = sample;
  if (
    !Number.isSafeInteger(frameIndex) ||
    frameIndex < 0 ||
    !Number.isSafeInteger(frameRate.num) ||
    frameRate.num <= 0 ||
    !Number.isSafeInteger(frameRate.den) ||
    frameRate.den <= 0
  ) {
    throw new RangeError(
      `Invalid rational scene frame ${frameIndex} @ ${frameRate.num}/${frameRate.den}`,
    );
  }
  const fpsNum = BigInt(frameRate.num);
  const fpsDen = BigInt(frameRate.den);
  return {
    rootUsNum: BigInt(frameIndex) * 1_000_000n * fpsDen,
    fpsNum,
    frameIndex,
    frameRate,
  };
}

function defaultLoopDurationForClip(scene: SceneDocumentV1, clip: SceneClipV1): number | undefined {
  if (clip.take === undefined) return scene.animations?.[0]?.durationSec;
  return scene.animations?.find((anim) => anim.id === clip.take?.animationId)?.durationSec;
}

function explicitSceneBackground(project: JoyProjectV1, scene: SceneDocumentV1): Rgba | undefined {
  const inline = (scene as { readonly background?: unknown }).background;
  if (
    isPlainRecord(inline) &&
    typeof inline.r === 'number' &&
    typeof inline.g === 'number' &&
    typeof inline.b === 'number' &&
    typeof inline.a === 'number'
  ) {
    return { r: inline.r, g: inline.g, b: inline.b, a: inline.a };
  }
  const pluginBg = project.pluginData['joy.3d.background.v1'];
  if (isPlainRecord(pluginBg)) {
    const entry = pluginBg[scene.id];
    if (
      isPlainRecord(entry) &&
      typeof entry.r === 'number' &&
      typeof entry.g === 'number' &&
      typeof entry.b === 'number' &&
      typeof entry.a === 'number'
    ) {
      return { r: entry.r, g: entry.g, b: entry.b, a: entry.a };
    }
  }
  return undefined;
}

/**
 * Resolve every active `SceneClipV1` occurrence visible at `sample`, preserving hierarchical
 * parent composition timing (`[start, end)` half-open), clip gaps, hidden/disabled/soloed tracks,
 * `SceneClipV1.take`, camera overrides, and owning root-track z-order.
 */
export function resolveActiveSceneClipOccurrencesAt(
  visualProject: JoyProjectV1,
  timelineProject: SpikeProject,
  sample: SceneEvaluationSample,
): readonly ActiveSceneClipOccurrence[] {
  const { rootUsNum, fpsNum } = rationalNumeratorAndFps(sample);
  const sceneClips = visualProject.sceneClips ?? {};
  if (Object.keys(sceneClips).length === 0) return [];

  const hiddenClips = hiddenClipIds(timelineProject, visualProject);
  const clipObjects = readClipObjectMap(visualProject);
  const rootComp =
    timelineProject.compositions[visualProject.rootCompositionId] ??
    timelineProject.compositions[timelineProject.rootCompositionId];
  if (rootComp === undefined) return [];

  const activeOccurrences: ActiveSceneClipOccurrence[] = [];
  const matchedSceneClipIds = new Set<string>();

  const validateAndBuildOccurrence = (
    clipId: string,
    sceneClip: SceneClipV1,
    compositionId: string,
    trackId: string,
    zIndex: number,
    path: readonly string[],
    ancestors: readonly SceneClipAncestorWindowIR[],
  ): void => {
    matchedSceneClipIds.add(clipId);
    const clipValid = validateSceneClipV1(sceneClip, sceneClip.id);
    const scene = visualProject.sceneDocuments?.[sceneClip.sceneId];
    if (!clipValid || scene === undefined || !validateSceneDocumentV1(scene)) {
      const classified = classifyScene3dClipBinding({ id: clipId }, visualProject);
      if (classified.kind === 'legacy-baked-image' || classified.kind === 'html-scene') return;
      throw new Scene3DBindingError(
        clipId,
        sceneClip.sceneId,
        !clipValid
          ? 'SceneClipV1 failed v1 validation'
          : scene === undefined
            ? 'SceneDocumentV1 not found'
            : 'SceneDocumentV1 invalid',
      );
    }

    const timing = resolveSceneClipTimingAtRationalNumerator(
      sceneClip,
      rootUsNum,
      fpsNum,
      ancestors,
      defaultLoopDurationForClip(scene, sceneClip),
    );
    if (!timing.active) return;

    const boundObjectId = clipObjects[clipId];
    activeOccurrences.push({
      occurrenceKey: path.join('/'),
      compositionPath: path,
      clipId,
      sceneId: scene.id,
      sceneClip,
      scene,
      ...(boundObjectId === undefined ? {} : { objectId: boundObjectId }),
      compositionId,
      trackId,
      zIndex,
      ancestors,
      timing,
    });
  };

  const walkComposition = (
    composition: Composition,
    ancestors: readonly SceneClipAncestorWindowIR[],
    path: readonly string[],
    visiting: ReadonlySet<string>,
    rootBaseZIndex: number | undefined,
    compDepth: number,
  ): void => {
    const tracks = timelinePlaybackTracks(composition.id, composition.tracks, visualProject);
    const soloFamilies = new Set(tracks.filter((entry) => entry.solo).map((entry) => entry.family));

    for (let trackIdx = 0; trackIdx < tracks.length; trackIdx += 1) {
      const entry = tracks[trackIdx]!;
      const track = entry.classic;
      if (track === undefined || !entry.enabled) continue;
      if (entry.family === 'visual' && soloFamilies.has('visual') && !entry.solo) continue;

      const trackBaseZ =
        rootBaseZIndex !== undefined
          ? rootBaseZIndex + (track.order + 1) / Math.pow(1000, compDepth)
          : track.order + 1;

      const sortedClips = [...track.clips].sort(
        (a, b) => a.startUs - b.startUs || a.id.localeCompare(b.id),
      );
      for (let clipIdx = 0; clipIdx < sortedClips.length; clipIdx += 1) {
        const clip = sortedClips[clipIdx]!;
        if (hiddenClips.has(clip.id)) continue;

        if (clip.kind === 'video') {
          const sceneClip = sceneClips[clip.id];
          if (sceneClip === undefined) continue;
          const zIndex = trackBaseZ + clipIdx / Math.pow(1000, compDepth + 1);
          validateAndBuildOccurrence(
            clip.id,
            sceneClip,
            composition.id,
            track.id,
            zIndex,
            [...path, clip.id],
            ancestors,
          );
          continue;
        }

        if (clip.kind === 'composition') {
          if (visiting.has(clip.compositionId)) continue;
          const child = timelineProject.compositions[clip.compositionId];
          if (child === undefined) continue;
          const nextAncestors: SceneClipAncestorWindowIR[] = [
            ...ancestors,
            {
              startUs: clip.startUs,
              durationUs: clip.durationUs,
              childOffsetUs: clip.childOffsetUs,
              childDurationUs: timelineEffectiveDurationUs(child),
            },
          ];
          const compRootZ = rootBaseZIndex ?? trackBaseZ + clipIdx / 1000;
          walkComposition(
            child,
            nextAncestors,
            [...path, clip.id],
            new Set([...visiting, clip.compositionId]),
            compRootZ,
            compDepth + 1,
          );
        }
      }
    }

    // Handle SceneClipV1 entries placed directly in `visualProject.sceneClips` for this composition
    // without a mirror Spike VideoClip in `track.clips`.
    for (const sceneClip of Object.values(sceneClips)) {
      if (sceneClip.compositionId !== composition.id || matchedSceneClipIds.has(sceneClip.id))
        continue;
      if (hiddenClips.has(sceneClip.id)) continue;
      const trackEntry = tracks.find(
        (candidate) => (candidate.classic?.id ?? candidate.creative?.id) === sceneClip.trackId,
      );
      if (trackEntry !== undefined) {
        if (!trackEntry.enabled) continue;
        if (trackEntry.family === 'visual' && soloFamilies.has('visual') && !trackEntry.solo)
          continue;
      } else {
        const deckRow = visualProject.timelineTrackDeck?.rows.find(
          (row) => row.compositionId === composition.id && row.trackId === sceneClip.trackId,
        );
        if (deckRow !== undefined && !deckRow.enabled) continue;
      }
      const orderNum = trackEntry?.classic?.order ?? 0;
      const zIndex =
        rootBaseZIndex !== undefined
          ? rootBaseZIndex + (orderNum + 1) / Math.pow(1000, compDepth)
          : orderNum + 1;
      validateAndBuildOccurrence(
        sceneClip.id,
        sceneClip,
        composition.id,
        sceneClip.trackId,
        zIndex,
        [...path, sceneClip.id],
        ancestors,
      );
    }
  };

  walkComposition(rootComp, [], [], new Set([rootComp.id]), undefined, 0);

  return activeOccurrences.sort(
    (left, right) =>
      left.zIndex - right.zIndex || left.occurrenceKey.localeCompare(right.occurrenceKey),
  );
}

function paethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

async function inflateZlibBytes(compressed: Uint8Array): Promise<Uint8Array> {
  if (typeof DecompressionStream === 'function' && typeof ReadableStream === 'function') {
    const source = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(compressed);
        controller.close();
      },
    });
    const reader = source
      .pipeThrough(new DecompressionStream('deflate') as TransformStream<Uint8Array, Uint8Array>)
      .getReader();
    const chunks: Uint8Array[] = [];
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value !== undefined) chunks.push(value);
    }
    const total = chunks.reduce((sum, item) => sum + item.byteLength, 0);
    const out = new Uint8Array(total);
    let cursor = 0;
    for (const chunk of chunks) {
      out.set(chunk, cursor);
      cursor += chunk.byteLength;
    }
    return out;
  }
  throw new Error('PNG texture decoding requires Web DecompressionStream support.');
}

/**
 * Pure Web-API 8-bit PNG decoder (no Node `zlib` import so Vite web bundles remain clean)
 * used as an offline fallback when `createImageBitmap` is unavailable (e.g. Node Vitest).
 */
async function decodePngBytesToRgba(bytes: Uint8Array): Promise<SceneTextureImage> {
  const sig = [137, 80, 78, 71, 13, 10, 26, 10];
  if (bytes.byteLength < 33 || sig.some((value, idx) => bytes[idx] !== value)) {
    throw new Error('Unsupported offline texture format (expected PNG bytes).');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  let palette: Uint8Array | undefined;
  let trns: Uint8Array | undefined;
  const idatParts: Uint8Array[] = [];

  while (offset + 8 <= bytes.byteLength) {
    const length = view.getUint32(offset, false);
    const type = String.fromCharCode(
      bytes[offset + 4]!,
      bytes[offset + 5]!,
      bytes[offset + 6]!,
      bytes[offset + 7]!,
    );
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > bytes.byteLength) break;

    if (type === 'IHDR' && length >= 13) {
      width = view.getUint32(dataStart, false);
      height = view.getUint32(dataStart + 4, false);
      bitDepth = bytes[dataStart + 8]!;
      colorType = bytes[dataStart + 9]!;
      interlace = bytes[dataStart + 12]!;
    } else if (type === 'PLTE') {
      palette = bytes.subarray(dataStart, dataEnd);
    } else if (type === 'tRNS') {
      trns = bytes.subarray(dataStart, dataEnd);
    } else if (type === 'IDAT') {
      idatParts.push(bytes.subarray(dataStart, dataEnd));
    } else if (type === 'IEND') {
      break;
    }
    offset = dataEnd + 4;
  }

  if (width <= 0 || height <= 0 || bitDepth !== 8 || interlace !== 0) {
    throw new Error(
      `Unsupported PNG texture parameters ${width}x${height} depth=${bitDepth} interlace=${interlace}`,
    );
  }
  const channels =
    colorType === 0
      ? 1
      : colorType === 2
        ? 3
        : colorType === 3
          ? 1
          : colorType === 4
            ? 2
            : colorType === 6
              ? 4
              : 0;
  if (channels === 0) {
    throw new Error(`Unsupported PNG colorType ${colorType}`);
  }

  const totalIdat = idatParts.reduce((sum, part) => sum + part.byteLength, 0);
  const compressed = new Uint8Array(totalIdat);
  let cursor = 0;
  for (const part of idatParts) {
    compressed.set(part, cursor);
    cursor += part.byteLength;
  }
  const raw = await inflateZlibBytes(compressed);
  const stride = width * channels;
  if (raw.byteLength < (stride + 1) * height) {
    throw new Error('Truncated PNG IDAT payload.');
  }

  const unfiltered = new Uint8Array(width * height * channels);
  for (let y = 0; y < height; y += 1) {
    const rowIn = y * (stride + 1);
    const filter = raw[rowIn]!;
    const rowOut = y * stride;
    const prevRowOut = (y - 1) * stride;
    for (let x = 0; x < stride; x += 1) {
      const sample = raw[rowIn + 1 + x]!;
      const left = x >= channels ? unfiltered[rowOut + x - channels]! : 0;
      const up = y > 0 ? unfiltered[prevRowOut + x]! : 0;
      const upLeft = y > 0 && x >= channels ? unfiltered[prevRowOut + x - channels]! : 0;
      let val = sample;
      if (filter === 1) val = (sample + left) & 0xff;
      else if (filter === 2) val = (sample + up) & 0xff;
      else if (filter === 3) val = (sample + ((left + up) >> 1)) & 0xff;
      else if (filter === 4) val = (sample + paethPredictor(left, up, upLeft)) & 0xff;
      unfiltered[rowOut + x] = val;
    }
  }

  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i += 1) {
    const out = i * 4;
    if (colorType === 6) {
      const src = i * 4;
      rgba[out] = unfiltered[src]!;
      rgba[out + 1] = unfiltered[src + 1]!;
      rgba[out + 2] = unfiltered[src + 2]!;
      rgba[out + 3] = unfiltered[src + 3]!;
    } else if (colorType === 2) {
      const src = i * 3;
      rgba[out] = unfiltered[src]!;
      rgba[out + 1] = unfiltered[src + 1]!;
      rgba[out + 2] = unfiltered[src + 2]!;
      rgba[out + 3] = 255;
    } else if (colorType === 0) {
      const g = unfiltered[i]!;
      rgba[out] = g;
      rgba[out + 1] = g;
      rgba[out + 2] = g;
      rgba[out + 3] = 255;
    } else if (colorType === 4) {
      const src = i * 2;
      const g = unfiltered[src]!;
      rgba[out] = g;
      rgba[out + 1] = g;
      rgba[out + 2] = g;
      rgba[out + 3] = unfiltered[src + 1]!;
    } else if (colorType === 3) {
      const idx = unfiltered[i]!;
      const pOff = idx * 3;
      rgba[out] = palette?.[pOff] ?? 0;
      rgba[out + 1] = palette?.[pOff + 1] ?? 0;
      rgba[out + 2] = palette?.[pOff + 2] ?? 0;
      rgba[out + 3] = trns?.[idx] ?? 255;
    }
  }
  return { width, height, rgba };
}

async function decodeTextureBlobOffline(blob: Blob): Promise<SceneTextureImage> {
  if (typeof createImageBitmap === 'function' && typeof document !== 'undefined') {
    const bitmap = await createImageBitmap(blob);
    try {
      const canvas = document.createElement('canvas');
      canvas.width = bitmap.width;
      canvas.height = bitmap.height;
      const context = canvas.getContext('2d', { willReadFrequently: true });
      if (context !== null) {
        context.drawImage(bitmap, 0, 0);
        const imageData = context.getImageData(0, 0, bitmap.width, bitmap.height);
        return {
          width: imageData.width,
          height: imageData.height,
          rgba: new Uint8Array(imageData.data),
        };
      }
    } finally {
      bitmap.close();
    }
  }
  const buffer =
    typeof blob.arrayBuffer === 'function'
      ? await blob.arrayBuffer()
      : await new Promise<ArrayBuffer>((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(reader.result as ArrayBuffer);
          reader.onerror = () => reject(reader.error ?? new Error('Failed to read texture blob.'));
          reader.readAsArrayBuffer(blob);
        });
  return decodePngBytesToRgba(new Uint8Array(buffer));
}

function decodeBase64Bytes(b64: string): Uint8Array {
  const clean = b64.trim();
  const binary = atob(clean);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export class Scene3dFrameSurfaceRenderer {
  readonly #textureCache = new Map<string, SceneTextureImage>();
  readonly #explicitTextures: ReadonlyMap<string, SceneTextureImage> | undefined;

  constructor(explicitTextures?: ReadonlyMap<string, SceneTextureImage>) {
    this.#explicitTextures = explicitTextures;
  }

  async #resolveSceneTextures(
    project: JoyProjectV1,
    scene: SceneDocumentV1,
    loadProjectAssetBlob?: ProjectAssetBlobLoader,
    signal?: AbortSignal,
  ): Promise<ReadonlyMap<string, SceneTextureImage>> {
    const resolved = new Map<string, SceneTextureImage>(this.#explicitTextures);
    const embedded = (scene as { readonly embeddedTextures?: Readonly<Record<string, unknown>> })
      .embeddedTextures;

    for (const material of Object.values(scene.materials)) {
      for (const slot of SCENE_TEXTURE_SLOTS) {
        const ref = material[slot];
        if (typeof ref !== 'string' || ref.length === 0) continue;
        if (resolved.has(ref)) continue;
        if (embedded !== undefined && isPlainRecord(embedded[ref])) continue;

        const cached = this.#textureCache.get(ref);
        if (cached !== undefined) {
          resolved.set(ref, cached);
          continue;
        }

        if (ref.startsWith('data:image/png;base64,')) {
          const decoded = await decodePngBytesToRgba(
            decodeBase64Bytes(ref.slice('data:image/png;base64,'.length)),
          );
          this.#textureCache.set(ref, decoded);
          resolved.set(ref, decoded);
          continue;
        }

        if (loadProjectAssetBlob === undefined) continue;
        signal?.throwIfAborted();
        const shaMatch = /glb-([0-9a-f]{64})/i.exec(ref)?.[1]?.toLowerCase();
        const asset =
          project.assets[ref] ??
          Object.values(project.assets).find(
            (candidate) =>
              candidate.displayName === ref ||
              (shaMatch !== undefined && candidate.sha256?.toLowerCase() === shaMatch),
          );
        if (asset === undefined) continue;
        const blob = await loadProjectAssetBlob(asset.id);
        signal?.throwIfAborted();
        if (blob === undefined) continue;
        const decoded = await decodeTextureBlobOffline(blob);
        this.#textureCache.set(ref, decoded);
        resolved.set(ref, decoded);
      }
    }
    return resolved;
  }

  /**
   * Rasterize all active `SceneClipV1` occurrences at `sample` into straight-RGBA surfaces
   * sized exactly to `width x height` so composition z-order, transforms, crop, opacity, masks,
   * HTML overlays, and captions combine cleanly at target composition dimensions.
   */
  async renderActiveOccurrences(input: {
    readonly visualProject: JoyProjectV1;
    readonly timelineProject: SpikeProject;
    readonly sample: SceneEvaluationSample;
    readonly width: number;
    readonly height: number;
    readonly loadProjectAssetBlob?: ProjectAssetBlobLoader;
    readonly backgroundOverride?: Rgba;
    readonly signal?: AbortSignal;
  }): Promise<readonly RenderedSceneOccurrenceSurface[]> {
    const occurrences = resolveActiveSceneClipOccurrencesAt(
      input.visualProject,
      input.timelineProject,
      input.sample,
    );
    if (occurrences.length === 0) return [];

    input.signal?.throwIfAborted();
    const { renderHeadlessScene3D } = await import('@joy-media/renderer-headless');
    input.signal?.throwIfAborted();

    const { frameIndex, frameRate } = rationalNumeratorAndFps(input.sample);
    const usedObjectKeys = new Set<string>();
    const results: RenderedSceneOccurrenceSurface[] = [];

    for (const occurrence of occurrences) {
      input.signal?.throwIfAborted();
      const textures = await this.#resolveSceneTextures(
        input.visualProject,
        occurrence.scene,
        input.loadProjectAssetBlob,
        input.signal,
      );
      const sceneBg =
        input.backgroundOverride ??
        explicitSceneBackground(input.visualProject, occurrence.scene) ??
        TRANSPARENT_LAYER_BG;

      const renderResult = renderHeadlessScene3D({
        scene: occurrence.scene,
        width: input.width,
        height: input.height,
        frameIndex,
        frameRate,
        ancestors: occurrence.ancestors,
        clip: {
          id: occurrence.sceneClip.id,
          startUs: occurrence.sceneClip.startUs,
          durationUs: occurrence.sceneClip.durationUs,
          sourceInUs: occurrence.sceneClip.sourceInUs,
          ...(occurrence.sceneClip.playbackRate === undefined
            ? {}
            : { playbackRate: occurrence.sceneClip.playbackRate }),
          ...(occurrence.sceneClip.reversed === undefined
            ? {}
            : { reversed: occurrence.sceneClip.reversed }),
          ...(occurrence.sceneClip.playbackMode === undefined
            ? {}
            : { playbackMode: occurrence.sceneClip.playbackMode }),
          ...(occurrence.sceneClip.loopDurationUs === undefined
            ? {}
            : { loopDurationUs: occurrence.sceneClip.loopDurationUs }),
          ...(occurrence.sceneClip.take === undefined ? {} : { take: occurrence.sceneClip.take }),
          ...(occurrence.sceneClip.activeCameraNodeId === undefined
            ? {}
            : { activeCameraNodeId: occurrence.sceneClip.activeCameraNodeId }),
        },
        ...(occurrence.sceneClip.activeCameraNodeId === undefined
          ? {}
          : { activeCameraNodeId: occurrence.sceneClip.activeCameraNodeId }),
        background: sceneBg,
        textures,
      });

      const primaryObjectKey =
        occurrence.objectId !== undefined && !usedObjectKeys.has(occurrence.objectId)
          ? occurrence.objectId
          : `scene3d-occurrence:${occurrence.occurrenceKey}`;
      usedObjectKeys.add(primaryObjectKey);

      results.push({
        occurrence,
        bitmapKey: primaryObjectKey,
        bitmap: {
          width: renderResult.width,
          height: renderResult.height,
          data: new Uint8ClampedArray(renderResult.pixels),
        },
        renderResult,
      });
    }

    return results;
  }

  clear(): void {
    this.#textureCache.clear();
  }
}

export { evaluateNestedSceneClipAtRationalFrame };
