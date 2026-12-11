import { beforeEach, describe, expect, it, vi } from 'vitest';

const harness = vi.hoisted(() => ({
  capture: {
    composition: {
      snapshot: { kind: 'canonical' },
      readiness: { check: vi.fn(async () => ({ font: 'ready', asset: 'ready' })) },
    },
    paintFrame: vi.fn(),
    release: vi.fn(),
  },
  createCapture: vi.fn(),
  registerFonts: vi.fn(),
}));

vi.mock('./media-observation/isolated-composition-capture.js', () => ({
  createIsolatedCompositionCapture: harness.createCapture,
}));
vi.mock('./headless-project-fonts.js', () => ({
  registerHeadlessProjectFonts: harness.registerFonts,
}));

import {
  createDefaultEditableSceneDocument,
  createEmptyEditorProject,
} from '@joy-media/project-schema';
import { makeVideoClip, withClips } from '@joy-media/test-fixtures';
import { renderHeadlessFrame } from './headless-frame-render.js';
import { Scene3DBindingError } from './export-media-readiness.js';

const PNG = new Blob([new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1])], { type: 'image/png' });

describe('headless sampled frame renderer', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    harness.createCapture.mockReturnValue(harness.capture);
    harness.registerFonts.mockResolvedValue(() => undefined);
    harness.capture.composition.readiness.check.mockResolvedValue({
      font: 'ready',
      asset: 'ready',
    });
    harness.capture.paintFrame.mockResolvedValue({
      width: 640,
      height: 360,
      toBlob: (callback: BlobCallback, type?: string) =>
        callback(type === 'image/png' ? PNG : null),
    });
  });

  it('samples the requested timestamp through the isolated composition capture and returns a bounded PNG', async () => {
    const signal = new AbortController().signal;
    const bundle = {
      visual: {
        rootCompositionId: 'root',
        compositions: { root: { width: 640, height: 360 } },
      },
      timeline: {},
    };

    const result = await renderHeadlessFrame({
      bundle: bundle as never,
      timeUs: 1_250_000,
      loadAsset: vi.fn(async () => undefined),
      signal,
    });

    expect(harness.createCapture).toHaveBeenCalledWith(
      expect.objectContaining({ cspSafe: true, requireCustomLuts: true }),
    );
    expect(harness.capture.composition.readiness.check).toHaveBeenCalledWith(
      harness.capture.composition.snapshot,
      signal,
    );
    expect(harness.capture.paintFrame).toHaveBeenCalledWith(1_250_000, signal);
    expect(result).toEqual({ blob: PNG, width: 640, height: 360 });
    expect(harness.capture.release).toHaveBeenCalledOnce();
  });

  it('rejects an unavailable project font and releases the renderer before the frame is published', async () => {
    harness.capture.composition.readiness.check.mockResolvedValue({
      font: 'missing',
      asset: 'ready',
    });
    const bundle = {
      visual: {
        rootCompositionId: 'root',
        compositions: { root: { width: 640, height: 360 } },
      },
      timeline: {},
    };

    await expect(
      renderHeadlessFrame({
        bundle: bundle as never,
        timeUs: 0,
        loadAsset: vi.fn(async () => undefined),
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow('A project font could not be loaded.');
    expect(harness.capture.paintFrame).not.toHaveBeenCalled();
    expect(harness.capture.release).toHaveBeenCalledOnce();
  });

  it('refuses a frame whose source disappeared during capture instead of publishing a placeholder', async () => {
    let loadVisibleAsset: ((id: string) => Promise<Blob | undefined>) | undefined;
    harness.createCapture.mockImplementationOnce(
      (input: { loadProjectAssetBlob: (id: string) => Promise<Blob | undefined> }) => {
        loadVisibleAsset = input.loadProjectAssetBlob;
        return harness.capture;
      },
    );
    harness.capture.paintFrame.mockImplementationOnce(async () => {
      expect(await loadVisibleAsset?.('active-picture')).toBeUndefined();
      return {
        width: 640,
        height: 360,
        toBlob: () => {
          throw new Error('unexpected publication');
        },
      };
    });
    const bundle = {
      visual: {
        rootCompositionId: 'root',
        compositions: { root: { width: 640, height: 360 } },
      },
      timeline: {},
    };
    await expect(
      renderHeadlessFrame({
        bundle: bundle as never,
        timeUs: 0,
        loadAsset: vi.fn(async () => undefined),
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow('A visible frame source is unavailable or changed.');
    expect(harness.capture.release).toHaveBeenCalledOnce();
  });

  it('registers verified headless project fonts before readiness and releases them after rendering', async () => {
    const releaseFonts = vi.fn();
    harness.registerFonts.mockResolvedValue(releaseFonts);
    const signal = new AbortController().signal;
    const bundle = {
      visual: { rootCompositionId: 'root', compositions: { root: { width: 640, height: 360 } } },
      timeline: {},
    };
    const loadAsset = vi.fn(async () => undefined);
    await renderHeadlessFrame({ bundle: bundle as never, timeUs: 0, loadAsset, signal });
    expect(harness.registerFonts).toHaveBeenCalledWith(bundle.visual, loadAsset, signal);
    expect(harness.registerFonts.mock.invocationCallOrder[0]).toBeLessThan(
      harness.capture.composition.readiness.check.mock.invocationCallOrder[0]!,
    );
    expect(releaseFonts).toHaveBeenCalledOnce();
  });

  it('does not publish a frame when font registration fails and releases the capture', async () => {
    harness.registerFonts.mockRejectedValue(new Error('A project font could not be loaded.'));
    const bundle = {
      visual: { rootCompositionId: 'root', compositions: { root: { width: 640, height: 360 } } },
      timeline: {},
    };
    await expect(
      renderHeadlessFrame({
        bundle: bundle as never,
        timeUs: 0,
        loadAsset: async () => undefined,
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow(/font/i);
    expect(harness.capture.paintFrame).not.toHaveBeenCalled();
    expect(harness.capture.release).toHaveBeenCalledOnce();
  });

  it('forwards explicit target render dimensions and rejects out-of-budget overrides', async () => {
    harness.capture.paintFrame.mockResolvedValue({
      width: 640,
      height: 360,
      toBlob: (callback: BlobCallback, type?: string) =>
        callback(type === 'image/png' ? PNG : null),
    });
    const bundle = {
      visual: {
        rootCompositionId: 'root',
        compositions: { root: { width: 1920, height: 1080 } },
      },
      timeline: {},
    };

    const result = await renderHeadlessFrame({
      bundle: bundle as never,
      timeUs: 500_000,
      width: 640,
      height: 360,
      loadAsset: vi.fn(async () => undefined),
      signal: new AbortController().signal,
    });
    expect(result).toEqual({ blob: PNG, width: 640, height: 360 });
    expect(harness.createCapture).toHaveBeenCalledWith(
      expect.objectContaining({ width: 640, height: 360 }),
    );

    await expect(
      renderHeadlessFrame({
        bundle: bundle as never,
        timeUs: 0,
        width: 3840,
        height: 2160,
        loadAsset: vi.fn(async () => undefined),
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow(/exceeds the offscreen capture limit/i);
  });

  it('permits valid live SceneClipV1 and legacy baked image 3D layers while failing closed on broken 3D bindings', async () => {
    const base = createEmptyEditorProject({
      projectId: 'headless-3d-check',
      title: 'Headless 3D',
      now: '2026-12-11T00:00:00.000Z',
      width: 640,
      height: 360,
      fps: 24,
    });
    const sceneDoc = createDefaultEditableSceneDocument('scene-valid');

    // 1. Valid live SceneClipV1 + SceneDocumentV1 succeeds cleanly.
    const liveBundle = {
      ...base,
      timeline: withClips(base.timeline, 'track-1', [
        makeVideoClip('clip-live-3d', 0, 1_000_000, { assetId: 'scene-asset-1' }),
      ]),
      visual: {
        ...base.visual,
        assets: {
          'scene-asset-1': {
            id: 'scene-asset-1',
            kind: 'image' as const,
            displayName: '3D Scene · scene-valid',
            descriptor: { mimeType: 'application/vnd.joy.scene+json' },
          },
        },
        sceneDocuments: { 'scene-valid': sceneDoc },
        sceneClips: {
          'clip-live-3d': {
            id: 'clip-live-3d',
            sceneId: 'scene-valid',
            compositionId: base.timeline.rootCompositionId,
            trackId: 'track-1',
            startUs: 0,
            durationUs: 1_000_000,
            sourceInUs: 0,
          },
        },
        pluginData: {
          ...base.visual.pluginData,
          'joy.timelineElementKinds': { 'clip-live-3d': 'scene3d' as const },
        },
      },
    };
    const liveResult = await renderHeadlessFrame({
      bundle: liveBundle as never,
      timeUs: 0,
      loadAsset: async () => undefined,
      signal: new AbortController().signal,
    });
    expect(liveResult.blob).toBe(PNG);

    // 2. Valid legacy joy.3d.v1 image-backed layer (no live SceneClipV1) succeeds cleanly.
    const legacyBundle = {
      ...base,
      timeline: withClips(base.timeline, 'track-1', [
        makeVideoClip('clip-legacy-3d', 0, 1_000_000, { assetId: 'legacy-baked-png' }),
      ]),
      visual: {
        ...base.visual,
        assets: {
          'legacy-baked-png': {
            id: 'legacy-baked-png',
            kind: 'image' as const,
            displayName: 'Baked 3D Layer',
            bytes: 128,
            descriptor: { mimeType: 'image/png', width: 640, height: 360 },
          },
        },
        pluginData: {
          ...base.visual.pluginData,
          'joy.timelineElementKinds': { 'clip-legacy-3d': 'scene3d' as const },
          'joy.3d.clipScenes.v1': { 'clip-legacy-3d': 'legacy-scene' },
        },
      },
    };
    const legacyResult = await renderHeadlessFrame({
      bundle: legacyBundle as never,
      timeUs: 0,
      loadAsset: async () => undefined,
      signal: new AbortController().signal,
    });
    expect(legacyResult.blob).toBe(PNG);

    // 3. Broken live SceneClipV1 (missing SceneDocumentV1, synthetic asset) fails closed with SCENE3D_BROKEN_BINDING.
    const brokenBundle = {
      ...liveBundle,
      visual: {
        ...liveBundle.visual,
        sceneDocuments: {},
      },
    };
    await expect(
      renderHeadlessFrame({
        bundle: brokenBundle as never,
        timeUs: 0,
        loadAsset: async () => undefined,
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow(Scene3DBindingError);
    expect(harness.capture.paintFrame).toHaveBeenCalledTimes(2);
    expect(harness.capture.release).toHaveBeenCalledTimes(3);
  });
});
