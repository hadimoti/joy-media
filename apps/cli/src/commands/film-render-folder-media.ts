import { filmTools } from './film-render-tools.js';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import {
  buildActiveTimelineRenderPlan,
  evaluateUniversalCameraTransform,
} from '@joy-media/evaluator';
import { spawnManagedTreeProcess } from '@joy-media/joy-agent-engine/node';
import type { ProjectDocumentBundle } from '@joy-media/project-persistence';
import {
  materializeProjectFolderAsset,
  type ProjectFolderHandle,
  type MaterializedFolderAsset,
} from '@joy-media/project-persistence/desktop';
import {
  frameStartUs,
  sourceTimeAtVideoClipTime,
  type AssetRecordV1,
  type VideoClip,
} from '@joy-media/project-schema';
import {
  decodeAudioFileWithFfmpeg,
  FILM_AUDIO_SAMPLE_RATE,
  type DecodedMediaAsset,
  type PlannedFilmProgram,
} from './film-render-compositor.js';

const probe = promisify(execFile);
const localInput = [
  '-v',
  'error',
  '-protocol_whitelist',
  'file',
  '-format_whitelist',
  'mov,matroska,webm,avi,mpeg,mpegts,jpeg_pipe,png_pipe,webp_pipe,gif,bmp_pipe,tiff_pipe,avif,flv,ogg,mxf',
];

export interface FolderFrame extends DecodedMediaAsset {
  readonly sourceWidth: number;
  readonly sourceHeight: number;
  readonly displayAdjusted?: boolean;
  readonly childPlacement?: boolean;
  readonly objectId?: string;
}

interface ChildLayerOrder {
  readonly rootClipId: string;
  /** Pairs of track and within-track order from the root placement to the child clip. */
  readonly path: readonly number[];
}

interface ChildImageFrame extends ChildLayerOrder {
  readonly frame: FolderFrame;
}

export interface FolderFrameSet {
  readonly clips: ReadonlyMap<string, FolderFrame>;
  readonly objects: ReadonlyMap<string, FolderFrame>;
  readonly childImages?: readonly ChildImageFrame[];
}

async function probeDimensions(path: string, plan: PlannedFilmProgram, signal: AbortSignal) {
  const { stdout } = await probe(
    filmTools().ffprobe,
    [
      ...localInput,
      '-select_streams',
      'V:0',
      '-show_entries',
      'stream=width,height,sample_aspect_ratio,pix_fmt:stream_side_data=rotation',
      '-of',
      'json',
      path,
    ],
    { signal, windowsHide: true, maxBuffer: 16384 },
  );
  const stream = (
    JSON.parse(stdout) as {
      streams?: {
        width: number;
        height: number;
        sample_aspect_ratio?: string;
        pix_fmt?: string;
        side_data_list?: { rotation?: number }[];
      }[];
    }
  ).streams?.[0];
  if (!stream) throw new Error('MEDIA_STREAM_MISSING');
  const [num, den] = (stream.sample_aspect_ratio ?? '').split(':').map(Number);
  const sar = num && den && num > 0 && den > 0 ? num / den : 1;
  const rotation =
    stream.side_data_list?.find((entry) => entry.rotation !== undefined)?.rotation ?? 0;
  const swapped = Math.abs(rotation) % 180 === 90;
  const displayWidth = Math.round(stream.width * sar);
  const sourceWidth = swapped ? stream.height : displayWidth;
  const sourceHeight = swapped ? displayWidth : stream.height;
  if (
    !sourceWidth ||
    !sourceHeight ||
    !Number.isSafeInteger(sourceWidth) ||
    !Number.isSafeInteger(sourceHeight) ||
    sourceWidth < 1 ||
    sourceHeight < 1
  )
    throw new Error('MEDIA_DIMENSIONS_INVALID');
  const scale = Math.min(
    1,
    plan.dimensions.width / sourceWidth,
    plan.dimensions.height / sourceHeight,
  );
  const width = Math.max(1, Math.round(sourceWidth * scale));
  const height = Math.max(1, Math.round(sourceHeight * scale));
  return {
    sourceWidth,
    sourceHeight,
    width,
    height,
    displayAdjusted: swapped || sar !== 1,
    yuv420: stream.pix_fmt === 'yuv420p',
  };
}

interface VerifiedAsset {
  file: MaterializedFolderAsset;
  size: Awaited<ReturnType<typeof probeDimensions>>;
}

// Keep reverse windows in the decoder's compact pixel format, before conversion
// to wire RGBA. Limit both the number of frames and the estimated pixel storage.
export function reverseWindowFrames(width: number, height: number, yuv420: boolean) {
  const bytesPerFrame = yuv420
    ? width * height + 2 * Math.ceil(width / 2) * Math.ceil(height / 2)
    : width * height * 4;
  return Math.min(32, Math.max(1, Math.floor((96 * 1024 * 1024) / bytesPerFrame)));
}

// Forward movement runs through one decoder at the effective sample rate. Reverse
// movement runs forward over a bounded window, then yields that window backwards.
async function* streamFrames(
  original: VerifiedAsset,
  video: boolean,
  sourceUs: number,
  plan: PlannedFilmProgram,
  signal: AbortSignal,
  rate: number,
  reverseCount: number,
) {
  const { sourceWidth, sourceHeight, width, height, displayAdjusted } = original.size;
  const path = original.file.path;
  // Keep a short preroll so a seek between source frames samples the preceding presentation.
  const seekUs = video ? Math.max(0, sourceUs - 1_000_000) : 0;
  // Compensate for microsecond rounding at rational frame boundaries before rounding up.
  const fps = video
    ? 'settb=AVTB,setpts=PTS-' +
      (sourceUs - seekUs + 1) +
      ',fps=fps=' +
      plan.rateString +
      '/' +
      (Math.abs(rate) || 1) +
      ':start_time=0:round=up,'
    : '';
  signal.throwIfAborted();
  const decoder = spawnManagedTreeProcess(
    filmTools().ffmpeg,
    [
      ...localInput,
      '-xerror',
      ...(seekUs ? ['-ss', (seekUs / 1e6).toFixed(6)] : []),
      '-i',
      path,
      '-map',
      '0:V:0',
      ...(video && !reverseCount ? [] : ['-frames:v', String(reverseCount || 1)]),
      '-vf',
      fps +
        'scale=' +
        width +
        ':' +
        height +
        (reverseCount
          ? ',format=' +
            (original.size.yuv420 ? 'yuv420p' : 'rgba') +
            ',trim=end_frame=' +
            reverseCount +
            ',reverse'
          : ''),
      '-pix_fmt',
      'rgba',
      '-f',
      'rawvideo',
      'pipe:1',
    ],
    { stdio: ['ignore', 'pipe', 'ignore'] },
  );
  const abort = () => {
    void decoder.terminate({ graceMs: 250 });
  };
  signal.addEventListener('abort', abort, { once: true });
  try {
    const size = width * height * 4;
    let rgba = Buffer.allocUnsafe(size);
    let offset = 0;
    let emitted = 0;
    for await (const chunk of decoder.child.stdout!) {
      const bytes = chunk as Buffer;
      for (let pos = 0; pos < bytes.length;) {
        const n = bytes.copy(rgba, offset, pos, pos + size - offset);
        pos += n;
        offset += n;
        if (offset === size) {
          emitted++;
          yield { rgba, width, height, sourceWidth, sourceHeight, displayAdjusted };
          offset = 0;
          rgba = Buffer.allocUnsafe(size);
        }
      }
    }
    if (
      (await decoder.exitPromise).code !== 0 ||
      offset !== 0 ||
      (reverseCount && emitted !== reverseCount)
    )
      throw new Error('MEDIA_DECODE_FAILED');
  } finally {
    signal.removeEventListener('abort', abort);
    await decoder.terminate({ graceMs: 250 });
  }
}

async function verifyAsset(
  folder: ProjectFolderHandle,
  asset: AssetRecordV1,
  stageDir: string,
  plan: PlannedFilmProgram,
  signal: AbortSignal,
  scratchOptions?: Parameters<typeof materializeProjectFolderAsset>[4],
) {
  const result = await materializeProjectFolderAsset(
    folder,
    {
      id: asset.id,
      kind: asset.kind,
      ...(asset.sha256 === undefined ? {} : { sha256: asset.sha256 }),
      ...(asset.bytes === undefined ? {} : { bytes: asset.bytes }),
    },
    stageDir,
    signal,
    scratchOptions,
  );
  if (!result.ok) throw new Error('MEDIA_ORIGINAL_UNAVAILABLE: ' + result.code);
  try {
    return { file: result.value, size: await probeDimensions(result.value.path, plan, signal) };
  } catch (error) {
    await result.value.dispose();
    throw error;
  }
}

function clipRate(clip: VideoClip | undefined, timeUs: number) {
  if (!clip) return 1;
  if (!clip.timeRemap) return (clip.reversed ? -1 : 1) * (clip.playbackRate ?? 1);
  const keys = clip.timeRemap.keyframes;
  const index = keys.findIndex((key) => key.timeUs > timeUs - clip.startUs);
  if (index <= 0) return 0;
  const before = keys[index - 1]!,
    after = keys[index]!;
  return before.interpolation === 'hold'
    ? 0
    : (after.sourceTimeUs - before.sourceTimeUs) / (after.timeUs - before.timeUs);
}

interface Stream {
  readonly rate: number;
  readonly reverseCount: number;
  readonly frames: ReturnType<typeof streamFrames>;
  readonly startUs: number;
  index: number;
  last?: FolderFrame;
  lastUs?: number;
}

function assertFilmRoots(bundle: ProjectDocumentBundle) {
  const { visual, timeline } = bundle;
  if (visual.rootCompositionId !== timeline.rootCompositionId)
    throw new Error(
      `MEDIA_ROOT_COMPOSITION_MISMATCH: Visual root "${visual.rootCompositionId}" and timeline root "${timeline.rootCompositionId}" must match before rendering.`,
    );
  if (
    !visual.compositions[visual.rootCompositionId] ||
    !timeline.compositions[timeline.rootCompositionId]
  )
    throw new Error(
      `MEDIA_MISSING_COMPOSITION: Restore root "${visual.rootCompositionId}" before rendering.`,
    );
}

function hasNestedPlacement(bundle: ProjectDocumentBundle) {
  const { visual, timeline } = bundle;
  return (
    Object.keys(visual.compositions).length > 1 ||
    Object.keys(timeline.compositions).length > 1 ||
    visual.universalTimeline?.items.some((item) => item.source.kind === 'composition') ||
    [
      visual.compositions[visual.rootCompositionId]!,
      timeline.compositions[timeline.rootCompositionId]!,
    ].some((comp) =>
      comp.tracks.some((track) => track.clips.some((clip) => clip.kind === 'composition')),
    )
  );
}

export function assertSupportedNestedVideo(bundle: ProjectDocumentBundle, timeUs: number) {
  assertFilmRoots(bundle);
  if (hasNestedPlacement(bundle)) {
    imagePlacements(bundle, timeUs, buildActiveTimelineRenderPlan(bundle.visual, timeUs));
  }
}

// Resolve image bindings by walking *placed* compositions. A child clip's local
// interval must never make that image visible directly on the root clock.
function imagePlacements(
  bundle: ProjectDocumentBundle,
  timeUs: number,
  rootPlan: ReturnType<typeof buildActiveTimelineRenderPlan>,
) {
  const { visual, timeline } = bundle;
  const raw = visual.pluginData['joy.clipObjects'];
  const bindings = new Map<string, string>();
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    for (const [clip, id] of Object.entries(raw))
      if (typeof id === 'string') bindings.set(clip, id);
  }
  for (const item of visual.universalTimeline?.items ?? []) {
    if (item.source.kind === 'object') bindings.set(item.id, item.source.id);
  }
  const bound = new Set(bindings.values());
  const visible = new Set<string>();
  const hidden = visual.pluginData['joy.timeline.hiddenClips'];
  const ancestors = new Set<string>();
  const childImages: (ChildLayerOrder & { readonly asset: AssetRecordV1 })[] = [];
  const childObjects = new Map<string, ChildLayerOrder>();
  const explicitItems = visual.universalTimeline?.items ?? [];
  function visit(id: string, localUs: number, parent?: ChildLayerOrder) {
    if (!visual.compositions[id] && !timeline.compositions[id])
      throw new Error(
        `MEDIA_MISSING_COMPOSITION: Restore child "${id}" or remove its placement before rendering.`,
      );
    if (ancestors.has(id)) throw new Error('MEDIA_INVALID_COMPOSITION_GRAPH');
    ancestors.add(id);
    const explicitIds = new Set(
      explicitItems.filter((item) => item.compositionId === id).map((item) => item.id),
    );
    function layerOrder(clipId: string, trackOrder: number, withinTrackOrder: number) {
      return {
        rootClipId: parent?.rootClipId ?? clipId,
        path: [...(parent?.path ?? []), trackOrder, withinTrackOrder],
      };
    }
    function recordSource(
      clipId: string,
      trackOrder: number,
      withinTrackOrder: number,
      objectId?: string,
      assetId?: string,
    ) {
      if (objectId) visible.add(objectId);
      if (!parent) return;
      const asset = assetId ? visual.assets[assetId] : undefined;
      if (asset?.kind === 'video') throw new Error('MEDIA_NESTED_VIDEO_UNSUPPORTED: ' + clipId);
      if (objectId) {
        childObjects.set(objectId, layerOrder(clipId, trackOrder, withinTrackOrder));
      } else if (
        asset?.kind === 'image' &&
        asset.descriptor?.mimeType !== 'application/vnd.joy.scene+json'
      ) {
        childImages.push({ ...layerOrder(clipId, trackOrder, withinTrackOrder), asset });
      }
    }
    if (explicitIds.size) {
      const projection =
        id === visual.rootCompositionId
          ? rootPlan
          : buildActiveTimelineRenderPlan({ ...visual, rootCompositionId: id }, localUs);
      for (const item of projection.items) {
        if (Array.isArray(hidden) && hidden.includes(item.id)) continue;
        const objectId = item.objectId ?? bindings.get(item.id);
        const assetId =
          item.assetId ?? (objectId ? visual.visualObjects[objectId]?.assetId : undefined);
        recordSource(item.id, item.trackOrder, item.withinTrackOrder, objectId, assetId);
        if (item.source.kind === 'composition') {
          if (!visual.compositions[item.source.id])
            throw new Error(
              `MEDIA_MISSING_COMPOSITION: Item "${item.id}" references missing child "${item.source.id}". Restore the child or remove the placement before rendering.`,
            );
          visit(
            item.source.id,
            (item.sourceInUs ?? 0) + localUs - item.startUs,
            layerOrder(item.id, item.trackOrder, item.withinTrackOrder),
          );
        }
      }
    }
    const creative = visual.compositions[id]?.tracks ?? [];
    const classic = timeline.compositions[id]?.tracks ?? [];
    const tracks = new Map([...creative, ...classic].map((track) => [track.id, track]));
    const solo = [...tracks.values()].some((t) => t.family !== 'audio' && t.solo);
    const seen = new Set<string>();
    for (const track of [...classic, ...creative]) {
      const state = tracks.get(track.id)!;
      if (!state.enabled || state.family === 'audio' || (solo && !state.solo)) continue;
      const clips = [...track.clips].sort(
        (left, right) => left.startUs - right.startUs || left.id.localeCompare(right.id),
      );
      for (const [index, clip] of clips.entries()) {
        if (seen.has(clip.id) || explicitIds.has(clip.id)) continue;
        seen.add(clip.id);
        const elapsed = localUs - clip.startUs;
        if (
          elapsed < 0 ||
          elapsed >= clip.durationUs ||
          (Array.isArray(hidden) && hidden.includes(clip.id))
        )
          continue;
        recordSource(
          clip.id,
          state.order,
          index * 2,
          bindings.get(clip.id),
          clip.kind === 'video' ? clip.assetId : undefined,
        );
        if (clip.kind === 'composition')
          visit(
            clip.compositionId,
            clip.childOffsetUs + elapsed,
            layerOrder(clip.id, state.order, index * 2),
          );
      }
    }
    ancestors.delete(id);
  }
  visit(visual.rootCompositionId, timeUs);
  return { bound, visible, childImages, childObjects };
}

// Predict visible coverage from the decoded source and authored geometry before composition.
// Be conservative if an upper layer, effect, rotation or crop could intentionally obscure it.
export function expectsVisibleSource(
  bundle: ProjectDocumentBundle,
  plan: PlannedFilmProgram,
  index: number,
  frames: FolderFrameSet,
): boolean {
  const { visual } = bundle;
  const timeUs = plan.rangeStartUs + frameStartUs(index, plan.frameRate);
  // Only an isolated source can prove that black output is an error. Shapes,
  // scenes, and text can occlude the source in subsequent compositor passes.
  if (
    frames.objects.size + frames.clips.size !== 1 ||
    frames.childImages?.length ||
    visual.pluginData['joy.html.scenes.v1'] !== undefined ||
    Object.values(visual.sceneClips ?? {}).some(
      (c) => timeUs >= c.startUs && timeUs < c.startUs + c.durationUs,
    ) ||
    Object.values(visual.visualObjects).some(
      (o) => o.kind === 'shape' || o.kind === 'html-scene' || o.kind === 'text',
    )
  )
    return false;
  const top = buildActiveTimelineRenderPlan(visual, timeUs).items.at(-1);
  const frame = frames.objects.values().next().value ?? (top && frames.clips.get(top.id));
  if (!frame || frame.displayAdjusted) return false;
  // A nested occurrence may have a parent camera or transform we cannot predict
  // from the root image's own transform alone.
  if (frame.childPlacement) return false;
  const { width: vw, height: vh } = plan.sourceDimensions;
  const fit = Math.min(vw / frame.sourceWidth, vh / frame.sourceHeight);
  let width = frame.sourceWidth * fit,
    height = frame.sourceHeight * fit;
  let x = (vw - width) / 2,
    y = (vh - height) / 2,
    opacity = 1;
  const obj = frame.objectId ? visual.visualObjects[frame.objectId] : undefined;
  if (obj) {
    if (obj.effects?.length) return false;
    const transform = evaluateUniversalCameraTransform(
      obj.id,
      visual.compositions[visual.rootCompositionId]?.activeCameraId,
      visual.visualObjects,
      timeUs,
      vh,
      visual.propertyAnimations,
    ).transform;
    if (
      transform.rotationDeg ||
      transform.scaleX <= 0 ||
      transform.scaleY <= 0 ||
      Object.values(transform.crop ?? {}).some((v) => v !== 0)
    )
      return false;
    const descriptor = obj.assetId ? visual.assets[obj.assetId]?.descriptor : undefined;
    width = (descriptor?.width ?? frame.sourceWidth) * transform.scaleX;
    height = (descriptor?.height ?? frame.sourceHeight) * transform.scaleY;
    ({ x, y, opacity } = transform);
  }
  if (opacity <= 0 || width <= 0 || height <= 0) return false;
  let bright = 0;
  // Sample the projected viewport, counting only non-transparent on-screen pixels.
  for (let row = 0; row < 64; row++) {
    const v = (((row + 0.5) * vh) / 64 - y) / height;
    if (v < 0 || v >= 1) continue;
    for (let col = 0; col < 64; col++) {
      const u = (((col + 0.5) * vw) / 64 - x) / width;
      if (u < 0 || u >= 1) continue;
      const off = (Math.floor(v * frame.height) * frame.width + Math.floor(u * frame.width)) * 4;
      const p = frame.rgba;
      if (
        (Math.max(p[off]!, p[off + 1]!, p[off + 2]!) * opacity * p[off + 3]!) / 255 > 40 &&
        ++bright >= 128
      )
        return true;
    }
  }
  return false;
}

export class FolderFilmMedia {
  private readonly originals = new Map<string, VerifiedAsset>();
  private readonly stills = new Map<string, FolderFrame>();
  private readonly streams = new Map<string, Stream>();
  constructor(
    private readonly folder: ProjectFolderHandle,
    private readonly bundle: ProjectDocumentBundle,
    private readonly stageDir: string,
    private readonly plan: PlannedFilmProgram,
    private readonly signal: AbortSignal,
    private readonly scratchOptions?: Parameters<typeof materializeProjectFolderAsset>[4],
  ) {}

  private async original(asset: AssetRecordV1) {
    let original = this.originals.get(asset.id);
    if (!original) {
      original = await verifyAsset(
        this.folder,
        asset,
        this.stageDir,
        this.plan,
        this.signal,
        this.scratchOptions,
      );
      this.originals.set(asset.id, original);
    }
    return original;
  }

  private async still(asset: AssetRecordV1) {
    let frame = this.stills.get(asset.id);
    if (!frame) {
      const original = await this.original(asset);
      for await (const sample of streamFrames(original, false, 0, this.plan, this.signal, 0, 0)) {
        frame = sample;
      }
      if (!frame) throw new Error('MEDIA_FRAME_MISSING');
      this.stills.set(asset.id, frame);
    }
    return frame;
  }

  async decodeAudioAssets(): Promise<Map<string, readonly [Float32Array, Float32Array]>> {
    assertFilmRoots(this.bundle);
    const decoded = new Map<string, readonly [Float32Array, Float32Array]>();
    const { visual, timeline } = this.bundle;
    const rootVisual = visual.compositions[visual.rootCompositionId];
    const rootTl =
      timeline.compositions[timeline.rootCompositionId] ??
      timeline.compositions[visual.rootCompositionId];
    const projectAudioClips = visual.audio?.clips ?? {};
    const needed = new Set<string>();
    for (const track of [...(rootVisual?.tracks ?? []), ...(rootTl?.tracks ?? [])]) {
      if (!track.enabled) continue;
      const trackIsAudio = 'family' in track && track.family === 'audio';
      for (const clip of track.clips) {
        if (clip.kind !== 'video') continue;
        const cfg = projectAudioClips[clip.id];
        const sourceId = cfg?.sourceAssetId ?? clip.assetId;
        const asset = visual.assets[sourceId];
        if (asset === undefined) continue;
        if (asset.kind === 'audio' || trackIsAudio || cfg !== undefined) {
          needed.add(sourceId);
        }
      }
    }
    for (const assetId of needed) {
      this.signal.throwIfAborted();
      const asset = visual.assets[assetId];
      if (asset === undefined) continue;
      if (asset.kind !== 'audio' && asset.kind !== 'video') continue;
      if (asset.sha256 === undefined && asset.bytes === undefined) continue;
      const materialized = await materializeProjectFolderAsset(
        this.folder,
        {
          id: asset.id,
          kind: asset.kind,
          ...(asset.sha256 === undefined ? {} : { sha256: asset.sha256 }),
          ...(asset.bytes === undefined ? {} : { bytes: asset.bytes }),
        },
        this.stageDir,
        this.signal,
        this.scratchOptions,
      );
      if (!materialized.ok) {
        if (asset.kind === 'audio') {
          throw new Error('MEDIA_ORIGINAL_UNAVAILABLE: ' + materialized.code);
        }
        continue;
      }
      try {
        const pcm = await decodeAudioFileWithFfmpeg(
          materialized.value.path,
          FILM_AUDIO_SAMPLE_RATE,
          this.signal,
        );
        if (pcm === undefined) {
          if (asset.kind === 'audio') {
            throw new Error(`MEDIA_AUDIO_DECODE_FAILED: ${asset.id}`);
          }
          continue;
        }
        decoded.set(asset.id, pcm);
      } finally {
        await materialized.value.dispose();
      }
    }
    return decoded;
  }

  async frame(index: number): Promise<FolderFrameSet> {
    assertFilmRoots(this.bundle);
    const { visual, timeline } = this.bundle;
    const timeUs = this.plan.rangeStartUs + frameStartUs(index, this.plan.frameRate);
    const active = buildActiveTimelineRenderPlan(visual, timeUs);
    const bindings = visual.pluginData['joy.clipObjects'];
    const hidden = visual.pluginData['joy.timeline.hiddenClips'];
    const result = new Map<string, FolderFrame>();
    const activeStills = new Set<string>();
    const tracks = timeline.compositions[timeline.rootCompositionId]?.tracks ?? [];
    for (const item of active.items) {
      if (
        item.elementKind === 'scene3d' ||
        visual.sceneClips?.[item.id] !== undefined ||
        (Array.isArray(hidden) && hidden.includes(item.id))
      )
        continue;
      const clip =
        tracks.find((t) => t.id === item.trackId)?.clips.find((c) => c.id === item.id) ??
        visual.compositions[visual.rootCompositionId]?.tracks
          .find((t) => t.id === item.trackId)
          ?.clips.find((c) => c.id === item.id);
      const bound =
        bindings && typeof bindings === 'object' && !Array.isArray(bindings)
          ? (bindings as Record<string, unknown>)[item.id]
          : undefined;
      const objectId = item.objectId ?? (typeof bound === 'string' ? bound : undefined);
      const assetId =
        item.assetId ?? (objectId ? visual.visualObjects[objectId]?.assetId : undefined);
      if (!assetId) continue;
      const asset = visual.assets[assetId];
      if (
        !asset ||
        (asset.kind !== 'image' && asset.kind !== 'video') ||
        asset.descriptor?.mimeType === 'application/vnd.joy.scene+json'
      )
        continue;
      if (asset.kind === 'image') {
        activeStills.add(asset.id);
        result.set(item.id, { ...(await this.still(asset)), ...(objectId ? { objectId } : {}) });
        continue;
      }
      const sourceUs =
        clip?.kind === 'video'
          ? sourceTimeAtVideoClipTime(clip, timeUs)
          : (item.sourceInUs ?? 0) + timeUs - item.startUs;
      if (sourceUs < 0) throw new Error('MEDIA_SOURCE_TIME_INVALID');
      const rate = clipRate(clip?.kind === 'video' ? clip : undefined, timeUs);
      let stream = this.streams.get(item.id);
      if (stream?.last && stream.lastUs === sourceUs) {
        result.set(item.id, stream.last);
        continue;
      }
      try {
        const tolerance = Math.ceil(Math.abs(rate)) + 1;
        if (
          !stream ||
          stream.rate !== rate ||
          (stream.reverseCount && stream.index >= stream.reverseCount) ||
          Math.abs(
            sourceUs -
              stream.startUs -
              (stream.index * 1e6 * rate * this.plan.frameRate.den) / this.plan.frameRate.num,
          ) > tolerance
        ) {
          await stream?.frames.return(undefined);
          const original = await this.original(asset);
          let reverseCount = 0;
          let firstUs = sourceUs;
          if (rate < 0 && clip?.kind === 'video') {
            const maxFrames = reverseWindowFrames(
              original.size.width,
              original.size.height,
              original.size.yuv420,
            );
            reverseCount = 1;
            while (reverseCount < maxFrames && index + reverseCount < this.plan.frameCount) {
              const nextTime =
                this.plan.rangeStartUs + frameStartUs(index + reverseCount, this.plan.frameRate);
              if (nextTime >= clip.startUs + clip.durationUs || clipRate(clip, nextTime) !== rate)
                break;
              const nextSource = sourceTimeAtVideoClipTime(clip, nextTime);
              if (
                nextSource < 0 ||
                Math.abs(nextSource - sourceUs - rate * (nextTime - timeUs)) > tolerance
              )
                break;
              firstUs = nextSource;
              reverseCount++;
            }
          }
          stream = {
            frames: streamFrames(
              original,
              asset.kind === 'video',
              firstUs,
              this.plan,
              this.signal,
              rate,
              reverseCount,
            ),
            index: 0,
            startUs: sourceUs,
            rate,
            reverseCount,
          };
          this.streams.set(item.id, stream);
        }
        stream.lastUs = sourceUs;
        const next = await stream.frames.next();
        if (next.done) throw new Error('MEDIA_FRAME_MISSING');
        stream.last = { ...next.value, ...(objectId ? { objectId } : {}) };
        stream.index++;
        result.set(item.id, stream.last);
      } catch (error) {
        this.signal.throwIfAborted();
        throw new Error('MEDIA_DECODE_FAILED for clip ' + item.id, { cause: error });
      }
    }
    for (const [id, stream] of this.streams) {
      if (result.has(id)) continue;
      await stream.frames.return(undefined);
      this.streams.delete(id);
    }
    // Include direct images and image bindings reached through active parents.
    const paired = new Set([...result.values()].map((frame) => frame.objectId));
    let placements = hasNestedPlacement(this.bundle)
      ? imagePlacements(this.bundle, timeUs, active)
      : undefined;
    const objects = new Map<string, FolderFrame>();
    for (const object of Object.values(visual.visualObjects)) {
      if (object.kind !== 'image' || !object.assetId || paired.has(object.id)) continue;
      placements ??= imagePlacements(this.bundle, timeUs, active);
      if (placements.bound.has(object.id) && !placements.visible.has(object.id)) continue;
      const asset = visual.assets[object.assetId];
      if (
        asset?.kind !== 'image' ||
        asset.descriptor?.mimeType === 'application/vnd.joy.scene+json'
      )
        continue;
      activeStills.add(asset.id);
      objects.set(object.id, {
        ...(await this.still(asset)),
        objectId: object.id,
        childPlacement: placements.bound.has(object.id),
      });
    }
    const childImages: ChildImageFrame[] = [];
    for (const [id, placement] of placements?.childObjects ?? []) {
      const frame = objects.get(id);
      if (frame) childImages.push({ ...placement, frame });
    }
    for (const { asset, ...placement } of placements?.childImages ?? []) {
      activeStills.add(asset.id);
      childImages.push({ ...placement, frame: await this.still(asset) });
    }
    for (const id of this.stills.keys()) if (!activeStills.has(id)) this.stills.delete(id);
    return { clips: result, objects, childImages };
  }
  async close() {
    try {
      await Promise.all([...this.streams.values()].map((s) => s.frames.return(undefined)));
    } finally {
      try {
        await Promise.all([...this.originals.values()].map((original) => original.file.dispose()));
      } finally {
        await this.folder.close();
      }
    }
  }
}
