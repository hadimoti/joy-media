import {
  createHtmlMediaDecoder,
  setHtmlMediaSource,
  type DecodedFrame,
  type HtmlMediaDecoder,
} from '@joy-media/playback-engine';
import { normalizePlaybackRate, type VideoClip } from '@joy-media/project-schema';
import type { DecodedPreviewFrame } from './editor-panel-context.js';
import {
  forgetPreviewMediaPresentation,
  seekAndWaitForPreviewMediaFrame,
} from './preview-media-seek.js';
import { sourceTimeForTransitionSample } from './transition-source-time.js';

export const MAX_PREVIEW_OVERLAY_SLOTS = 5;
const PLAYBACK_DRIFT_NUDGE_SECONDS = 0.045;
const MANUAL_SEEK_DRIFT_SECONDS = 0.025;
const OVERLAY_LOAD_TIMEOUT_MS = 10_000;

export interface PreviewOverlayResolvedSource {
  readonly url: string;
  readonly isProxy?: boolean | undefined;
  readonly effectiveAssetId?: string | undefined;
}

export interface PreviewOverlaySlot {
  clipId: string;
  readonly video: HTMLVideoElement;
  readonly canvas: HTMLCanvasElement;
  readonly decoder: HtmlMediaDecoder;
  sourceUrl: string;
  isProxy: boolean;
  loadingSourceUrl: string | undefined;
  lastUsedSeq: number;
}

export interface PreviewOverlayPoolHooks {
  readonly createVideo?: () => HTMLVideoElement;
  readonly createCanvas?: () => HTMLCanvasElement;
  readonly createDecoder?: (video: HTMLVideoElement, canvas: HTMLCanvasElement) => HtmlMediaDecoder;
  readonly seekAndWait?: typeof seekAndWaitForPreviewMediaFrame;
}

export type PreviewOverlayBuildFrame = (
  clip: VideoClip,
  decoded: DecodedFrame,
  intrinsic: { readonly width: number; readonly height: number },
  compositionTimeUs: number,
  isProxy: boolean,
) => DecodedPreviewFrame | undefined;

export type PreviewOverlayResolveSourceUrl = (
  clip: VideoClip,
) => Promise<string | PreviewOverlayResolvedSource | undefined>;

function defaultCreateVideo(): HTMLVideoElement {
  const video = document.createElement('video');
  video.muted = true;
  video.playsInline = true;
  video.preload = 'auto';
  return video;
}

function defaultCreateCanvas(): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  canvas.width = 0;
  canvas.height = 0;
  return canvas;
}

function waitForOverlayLoadedData(
  video: HTMLVideoElement,
  expectedUrl: string,
  signal?: AbortSignal,
  timeoutMs = OVERLAY_LOAD_TIMEOUT_MS,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error('Overlay video load timed out'));
    }, timeoutMs);
    const cleanup = () => {
      clearTimeout(timer);
      video.removeEventListener('loadeddata', onLoaded);
      video.removeEventListener('error', onError);
      signal?.removeEventListener('abort', onAbort);
    };
    const onAbort = () => {
      cleanup();
      reject(new DOMException('Overlay playback cancelled', 'AbortError'));
    };
    const onLoaded = () => {
      cleanup();
      if (signal?.aborted || video.src !== expectedUrl) {
        reject(new DOMException('Overlay playback cancelled', 'AbortError'));
        return;
      }
      resolve();
    };
    const onError = () => {
      cleanup();
      reject(new Error('Overlay video failed to load'));
    };
    video.addEventListener('loadeddata', onLoaded, { once: true });
    video.addEventListener('error', onError, { once: true });
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) onAbort();
    else if (video.readyState >= 2 && video.src === expectedUrl) onLoaded();
  });
}

/**
 * Multi-track live Program Monitor video decoder pool.
 *
 * Keeps secondary stacked video tracks (`V2`, `V3`, ...) decoded on dedicated
 * muted `<video>` + `<canvas>` + `HtmlMediaDecoder` slots synced to the master
 * transport clock so overlapping clips (such as alpha captions over 3D video)
 * render together in both paused scrub and Spacebar playback.
 */
export class PreviewVideoOverlayPool {
  readonly #slots = new Map<string, PreviewOverlaySlot>();
  readonly #resolvedSources = new Map<string, PreviewOverlayResolvedSource>();
  readonly #inFlightLoads = new Map<string, symbol>();
  #activeClipIds: ReadonlySet<string> = new Set();
  #playingAbort: AbortController | null = null;
  readonly #maxSlots: number;
  readonly #createVideo: () => HTMLVideoElement;
  readonly #createCanvas: () => HTMLCanvasElement;
  readonly #createDecoder: (video: HTMLVideoElement, canvas: HTMLCanvasElement) => HtmlMediaDecoder;
  readonly #seekAndWait: typeof seekAndWaitForPreviewMediaFrame;
  #useSeq = 0;
  #pausedAbort: AbortController | null = null;
  #disposed = false;

  constructor(maxSlots = MAX_PREVIEW_OVERLAY_SLOTS, hooks: PreviewOverlayPoolHooks = {}) {
    this.#maxSlots = Math.max(1, maxSlots);
    this.#createVideo = hooks.createVideo ?? defaultCreateVideo;
    this.#createCanvas = hooks.createCanvas ?? defaultCreateCanvas;
    this.#createDecoder = hooks.createDecoder ?? ((v, c) => createHtmlMediaDecoder(v, c));
    this.#seekAndWait = hooks.seekAndWait ?? seekAndWaitForPreviewMediaFrame;
  }

  get slotCount(): number {
    return this.#slots.size;
  }

  invalidateResolvedUrls(): void {
    this.#resolvedSources.clear();
  }

  /**
   * Detach all pooled `<video>` elements and clear cached `blob:` URLs before
   * `ProjectMediaResolver.clear()` revokes them.
   */
  resetSources(): void {
    this.pauseAll();
    for (const slot of this.#slots.values()) {
      forgetPreviewMediaPresentation(slot.video);
      slot.sourceUrl = '';
      slot.isProxy = false;
      slot.video.removeAttribute('src');
      slot.video.load();
    }
    this.#resolvedSources.clear();
    this.#inFlightLoads.clear();
    this.#activeClipIds = new Set();
  }

  pauseAll(): void {
    this.#pausedAbort?.abort();
    this.#pausedAbort = null;
    this.#playingAbort?.abort();
    this.#playingAbort = null;
    for (const slot of this.#slots.values()) {
      slot.video.pause();
    }
  }

  dispose(): void {
    this.#disposed = true;
    this.resetSources();
    for (const slot of this.#slots.values()) {
      slot.canvas.width = 0;
      slot.canvas.height = 0;
    }
    this.#slots.clear();
  }

  #acquireSlot(
    clipId: string,
    activeIds: ReadonlySet<string> = this.#activeClipIds,
  ): PreviewOverlaySlot {
    const existing = this.#slots.get(clipId);
    if (existing !== undefined) {
      existing.lastUsedSeq = ++this.#useSeq;
      return existing;
    }
    if (this.#slots.size >= this.#maxSlots) {
      let oldestInactive: PreviewOverlaySlot | undefined;
      let oldestAny: PreviewOverlaySlot | undefined;
      for (const candidate of this.#slots.values()) {
        if (oldestAny === undefined || candidate.lastUsedSeq < oldestAny.lastUsedSeq) {
          oldestAny = candidate;
        }
        if (
          !activeIds.has(candidate.clipId) &&
          (oldestInactive === undefined || candidate.lastUsedSeq < oldestInactive.lastUsedSeq)
        ) {
          oldestInactive = candidate;
        }
      }
      const oldest = oldestInactive ?? oldestAny;
      if (oldest !== undefined) {
        this.#slots.delete(oldest.clipId);
        oldest.video.pause();
        oldest.clipId = clipId;
        oldest.lastUsedSeq = ++this.#useSeq;
        this.#slots.set(clipId, oldest);
        return oldest;
      }
    }
    const video = this.#createVideo();
    const canvas = this.#createCanvas();
    const decoder = this.#createDecoder(video, canvas);
    const slot: PreviewOverlaySlot = {
      clipId,
      video,
      canvas,
      decoder,
      sourceUrl: '',
      isProxy: false,
      loadingSourceUrl: undefined,
      lastUsedSeq: ++this.#useSeq,
    };
    this.#slots.set(clipId, slot);
    return slot;
  }

  #pauseInactiveSlots(activeIds: ReadonlySet<string>): void {
    for (const [clipId, slot] of this.#slots) {
      if (!activeIds.has(clipId)) {
        slot.video.pause();
      }
    }
  }

  #sourceCacheKey(clip: VideoClip, effectiveAssetId?: string): string {
    return `${clip.id}:${effectiveAssetId ?? clip.assetId}`;
  }

  async #resolveSource(
    clip: VideoClip,
    resolveSourceUrl: PreviewOverlayResolveSourceUrl,
    effectiveAssetId?: string,
  ): Promise<PreviewOverlayResolvedSource | undefined> {
    const cacheKey = this.#sourceCacheKey(clip, effectiveAssetId);
    const cached = this.#resolvedSources.get(cacheKey);
    if (cached !== undefined) return cached;
    const raw = await resolveSourceUrl(clip);
    if (raw === undefined || this.#disposed) return undefined;
    const resolved: PreviewOverlayResolvedSource =
      typeof raw === 'string' ? { url: raw, isProxy: false } : raw;
    this.#resolvedSources.set(cacheKey, resolved);
    if (resolved.effectiveAssetId !== undefined) {
      this.#resolvedSources.set(this.#sourceCacheKey(clip, resolved.effectiveAssetId), resolved);
    }
    return resolved;
  }

  async syncPaused(input: {
    readonly clips: readonly VideoClip[];
    readonly playheadUs: number;
    readonly resolveSourceUrl: PreviewOverlayResolveSourceUrl;
    readonly getEffectiveAssetId?: (clip: VideoClip) => string;
    readonly isCurrent: () => boolean;
    readonly nextToken: () => number;
    readonly buildFrame: PreviewOverlayBuildFrame;
  }): Promise<readonly DecodedPreviewFrame[]> {
    this.#pausedAbort?.abort();
    const controller = new AbortController();
    this.#pausedAbort = controller;
    const activeIds = new Set(input.clips.map((clip) => clip.id));
    this.#activeClipIds = activeIds;
    this.#pauseInactiveSlots(activeIds);
    if (input.clips.length === 0 || this.#disposed) return [];

    const results = await Promise.all(
      input.clips
        .slice(0, this.#maxSlots)
        .map(async (clip): Promise<DecodedPreviewFrame | undefined> => {
          try {
            const effAssetId = input.getEffectiveAssetId?.(clip);
            const resolved = await this.#resolveSource(clip, input.resolveSourceUrl, effAssetId);
            if (
              resolved === undefined ||
              this.#disposed ||
              controller.signal.aborted ||
              !input.isCurrent()
            ) {
              return undefined;
            }
            const slot = this.#acquireSlot(clip.id, activeIds);
            slot.video.pause();
            const sourceTimeUs = sourceTimeForTransitionSample(clip, input.playheadUs, undefined);
            if (slot.sourceUrl !== resolved.url) {
              forgetPreviewMediaPresentation(slot.video);
              setHtmlMediaSource(slot.video, resolved.url);
              slot.sourceUrl = resolved.url;
            }
            slot.isProxy = resolved.isProxy === true;
            await this.#seekAndWait(slot.video, {
              signal: controller.signal,
              sourceUrl: resolved.url,
              expectedTimeSeconds: sourceTimeUs / 1_000_000,
            });
            if (this.#disposed || controller.signal.aborted || !input.isCurrent()) return undefined;
            if (
              slot.video.src !== resolved.url ||
              slot.video.videoWidth === 0 ||
              slot.video.videoHeight === 0
            ) {
              return undefined;
            }
            const decoded = slot.decoder.captureCurrentFrame(input.nextToken());
            if (decoded.bitmap === undefined) return undefined;
            return input.buildFrame(
              clip,
              decoded,
              { width: slot.video.videoWidth, height: slot.video.videoHeight },
              input.playheadUs,
              slot.isProxy,
            );
          } catch {
            return undefined;
          }
        }),
    );
    if (this.#pausedAbort === controller) this.#pausedAbort = null;
    return results.filter((entry): entry is DecodedPreviewFrame => entry !== undefined);
  }

  async syncPlaying(input: {
    readonly clips: readonly VideoClip[];
    readonly playheadUs: number;
    readonly resolveSourceUrl: PreviewOverlayResolveSourceUrl;
    readonly getEffectiveAssetId?: (clip: VideoClip) => string;
    readonly isCurrent: () => boolean;
    readonly nextToken: () => number;
    readonly buildFrame: PreviewOverlayBuildFrame;
  }): Promise<readonly DecodedPreviewFrame[]> {
    this.#pausedAbort?.abort();
    this.#pausedAbort = null;
    this.#playingAbort?.abort();
    const playController = new AbortController();
    this.#playingAbort = playController;
    const activeIds = new Set(input.clips.map((clip) => clip.id));
    this.#activeClipIds = activeIds;
    this.#pauseInactiveSlots(activeIds);
    if (input.clips.length === 0 || this.#disposed) return [];

    const frames = await Promise.all(
      input.clips
        .slice(0, this.#maxSlots)
        .map(async (clip): Promise<DecodedPreviewFrame | undefined> => {
          const effAssetId = input.getEffectiveAssetId?.(clip);
          const loadKey = this.#sourceCacheKey(clip, effAssetId);
          const loadToken = Symbol(loadKey);
          this.#inFlightLoads.set(loadKey, loadToken);
          try {
            const resolved = await this.#resolveSource(clip, input.resolveSourceUrl, effAssetId);
            if (
              resolved === undefined ||
              this.#disposed ||
              playController.signal.aborted ||
              !input.isCurrent()
            )
              return undefined;
            const slot = this.#acquireSlot(clip.id, activeIds);
            const sourceTimeUs = sourceTimeForTransitionSample(clip, input.playheadUs, undefined);
            const expectedSec = Math.max(0, sourceTimeUs / 1_000_000);
            if (slot.sourceUrl !== resolved.url || slot.video.src !== resolved.url) {
              forgetPreviewMediaPresentation(slot.video);
              setHtmlMediaSource(slot.video, resolved.url);
              slot.sourceUrl = resolved.url;
              await waitForOverlayLoadedData(slot.video, resolved.url, playController.signal);
              if (this.#disposed || playController.signal.aborted || !input.isCurrent())
                return undefined;
            }
            slot.isProxy = resolved.isProxy === true;
            const rate = normalizePlaybackRate(clip.playbackRate);
            const isNormalForward =
              rate !== 0 && clip.reversed !== true && clip.timeRemap === undefined;
            slot.video.muted = true;
            slot.video.playbackRate = isNormalForward ? rate : 1;
            slot.video.currentTime = expectedSec;
            if (isNormalForward) {
              await slot.video.play().catch(() => undefined);
            } else {
              slot.video.pause();
            }
            if (this.#disposed || playController.signal.aborted || !input.isCurrent())
              return undefined;
            if (
              slot.video.readyState < 2 ||
              slot.video.videoWidth === 0 ||
              slot.video.videoHeight === 0
            ) {
              return undefined;
            }
            const decoded = slot.decoder.captureCurrentFrame(input.nextToken());
            if (decoded.bitmap === undefined) return undefined;
            return input.buildFrame(
              clip,
              decoded,
              { width: slot.video.videoWidth, height: slot.video.videoHeight },
              input.playheadUs,
              slot.isProxy,
            );
          } catch {
            return undefined;
          } finally {
            if (this.#inFlightLoads.get(loadKey) === loadToken) {
              this.#inFlightLoads.delete(loadKey);
            }
          }
        }),
    );
    return frames.filter((entry): entry is DecodedPreviewFrame => entry !== undefined);
  }

  capturePlayingTick(input: {
    readonly clips: readonly VideoClip[];
    readonly compositionTimeUs: number;
    readonly resolveSourceUrl: PreviewOverlayResolveSourceUrl;
    readonly getEffectiveAssetId?: (clip: VideoClip) => string;
    readonly isCurrent: () => boolean;
    readonly nextToken: () => number;
    readonly buildFrame: PreviewOverlayBuildFrame;
  }): readonly DecodedPreviewFrame[] {
    if (this.#disposed) return [];
    const activeIds = new Set(input.clips.map((clip) => clip.id));
    this.#activeClipIds = activeIds;
    this.#pauseInactiveSlots(activeIds);
    if (input.clips.length === 0) return [];

    const frames: DecodedPreviewFrame[] = [];
    for (const clip of input.clips.slice(0, this.#maxSlots)) {
      const slot = this.#slots.get(clip.id);
      const effAssetId = input.getEffectiveAssetId?.(clip);
      const cacheKey = this.#sourceCacheKey(clip, effAssetId);
      const cached = this.#resolvedSources.get(cacheKey);
      if (slot === undefined || cached === undefined || slot.sourceUrl !== cached.url) {
        this.#ensurePlayingSlotAsync(
          clip,
          input.compositionTimeUs,
          input.resolveSourceUrl,
          input.isCurrent,
          effAssetId,
        );
        continue;
      }
      slot.lastUsedSeq = ++this.#useSeq;
      const sourceTimeUs = sourceTimeForTransitionSample(clip, input.compositionTimeUs, undefined);
      const expectedSec = Math.max(0, sourceTimeUs / 1_000_000);
      const rate = normalizePlaybackRate(clip.playbackRate);
      const isNormalForward = rate !== 0 && clip.reversed !== true && clip.timeRemap === undefined;
      if (isNormalForward) {
        if (slot.video.playbackRate !== rate) slot.video.playbackRate = rate;
        if (slot.video.paused && input.compositionTimeUs < clip.startUs + clip.durationUs) {
          slot.video.currentTime = expectedSec;
          void slot.video.play().catch(() => undefined);
        } else if (
          !slot.video.seeking &&
          Math.abs(slot.video.currentTime - expectedSec) > PLAYBACK_DRIFT_NUDGE_SECONDS
        ) {
          slot.video.currentTime = expectedSec;
        }
      } else {
        if (!slot.video.paused) slot.video.pause();
        if (
          !slot.video.seeking &&
          Math.abs(slot.video.currentTime - expectedSec) > MANUAL_SEEK_DRIFT_SECONDS
        ) {
          slot.video.currentTime = expectedSec;
        }
      }
      if (
        slot.video.readyState < 2 ||
        slot.video.videoWidth === 0 ||
        slot.video.videoHeight === 0
      ) {
        continue;
      }
      const decoded = slot.decoder.captureCurrentFrame(input.nextToken());
      if (decoded.bitmap === undefined) continue;
      const frame = input.buildFrame(
        clip,
        decoded,
        { width: slot.video.videoWidth, height: slot.video.videoHeight },
        input.compositionTimeUs,
        slot.isProxy,
      );
      if (frame !== undefined) frames.push(frame);
    }
    return frames;
  }

  #ensurePlayingSlotAsync(
    clip: VideoClip,
    compositionTimeUs: number,
    resolveSourceUrl: PreviewOverlayResolveSourceUrl,
    isCurrent: () => boolean,
    effectiveAssetId?: string,
  ): void {
    const loadKey = this.#sourceCacheKey(clip, effectiveAssetId);
    if (this.#inFlightLoads.has(loadKey) || this.#disposed) return;
    const loadToken = Symbol(loadKey);
    this.#inFlightLoads.set(loadKey, loadToken);
    const signal = this.#playingAbort?.signal;
    void (async () => {
      try {
        const resolved = await this.#resolveSource(clip, resolveSourceUrl, effectiveAssetId);
        if (resolved === undefined || this.#disposed || signal?.aborted || !isCurrent()) return;
        const slot = this.#acquireSlot(clip.id, this.#activeClipIds);
        if (slot.sourceUrl !== resolved.url || slot.video.src !== resolved.url) {
          forgetPreviewMediaPresentation(slot.video);
          setHtmlMediaSource(slot.video, resolved.url);
          slot.sourceUrl = resolved.url;
          await waitForOverlayLoadedData(slot.video, resolved.url, signal);
          if (this.#disposed || signal?.aborted || !isCurrent()) return;
        }
        slot.isProxy = resolved.isProxy === true;
        const sourceTimeUs = sourceTimeForTransitionSample(clip, compositionTimeUs, undefined);
        const rate = normalizePlaybackRate(clip.playbackRate);
        const isNormalForward =
          rate !== 0 && clip.reversed !== true && clip.timeRemap === undefined;
        slot.video.muted = true;
        slot.video.playbackRate = isNormalForward ? rate : 1;
        slot.video.currentTime = Math.max(0, sourceTimeUs / 1_000_000);
        if (isNormalForward) {
          await slot.video.play().catch(() => undefined);
        }
      } catch {
        // Non-fatal: overlay slot retries on next tick if clip remains active.
      } finally {
        if (this.#inFlightLoads.get(loadKey) === loadToken) {
          this.#inFlightLoads.delete(loadKey);
        }
      }
    })();
  }
}
