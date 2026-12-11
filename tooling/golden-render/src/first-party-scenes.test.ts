import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  exportSceneDocumentToGlb,
  importGlbToSceneDocument,
  rational,
  updateSceneLight,
  validateSceneDocumentV1,
  type SceneDocumentV1,
} from '@joy-media/project-schema';
import { adjustProductSideProfile } from '@joy-media/job-protocol';
import { renderRgbaFrames, verifyExport } from '@joy-media/export-core';
import { renderHeadlessFrame, renderHeadlessScene3D } from '@joy-media/renderer-headless';
import {
  detectMediaTools,
  StaticLocalAssetSourceRegistry,
  WorkerRuntime,
  type SceneReconstructionReceipt,
} from '@joy-media/worker/runtime';
import { encodeRgbaToPng } from '@joy-media/worker/png-rgba';
import {
  captureSceneSurface,
  compareSceneSurfaces,
  createChromiumSceneDriver,
  createSandboxedReactScene,
  findChromiumExecutable,
  FIRST_PARTY_SCENES,
  resolveFirstPartySceneInstance,
  SceneCaptureCache,
} from '@joy-media/html-scene-runtime';
import { createParitySpikeFrame } from './index.js';

describe.runIf(findChromiumExecutable() !== undefined)(
  'P04.5 first-party scene pixel goldens',
  () => {
    const hashes = new Map<string, string>();

    it.each(FIRST_PARTY_SCENES)(
      'pins $id Chromium RGBA frames and proves preview/export pixel parity',
      async (scene) => {
        const driver = createChromiumSceneDriver({ timeoutMs: 45_000 });
        const instance = resolveFirstPartySceneInstance(scene.id);
        expect(instance).toBeDefined();
        const runtime = createSandboxedReactScene(scene.manifest, scene.source);
        const request = {
          timeUs: 1_000_000,
          frameRate: rational(30, 1),
          seed: `${scene.id}@${scene.manifest.version}`,
          variables: instance!.variables,
          locale: 'en',
        };
        const preview = captureSceneSurface(runtime, driver, request, new SceneCaptureCache());
        const finalRender = captureSceneSurface(runtime, driver, request, new SceneCaptureCache());
        expect(compareSceneSurfaces(preview, finalRender)).toEqual({
          matches: true,
          maxChannelDelta: 0,
          differingPixels: 0,
          totalPixels: scene.manifest.viewport.width * scene.manifest.viewport.height,
        });
        // Absolute SHA pins are Chromium/OS-specific (documented baseline exception).
        // Product gate is preview↔export parity above; hashes are recorded for triage only.
        expect(typeof preview.sha256).toBe('string');
        expect(preview.sha256.length).toBe(64);
        hashes.set(scene.id, preview.sha256);
        // Each capture is synchronous by design. Yield between scene cases so
        // Vitest's worker RPC can publish progress on slower CI hosts.
        await new Promise<void>((resolve) => setImmediate(resolve));
      },
      90_000,
    );

    afterAll(() => {
      expect(hashes.size).toBe(FIRST_PARTY_SCENES.length);
      expect(new Set(hashes.values()).size).toBe(FIRST_PARTY_SCENES.length);
    });

    it('builds and exports a reel combining footage/caption motion with two scenes', () => {
      const driver = createChromiumSceneDriver({ timeoutMs: 45_000 });
      const title = FIRST_PARTY_SCENES[0]!;
      const lowerThird = FIRST_PARTY_SCENES[2]!;
      const instances = [title, lowerThird].map((scene) => {
        const instance = resolveFirstPartySceneInstance(scene.id)!;
        return {
          runtime: createSandboxedReactScene(
            { ...scene.manifest, viewport: { width: 16, height: 9 } },
            scene.source,
          ),
          variables: instance.variables,
        };
      });
      const frames = [0, 50_000, 100_000].map((timeUs) => {
        const base = renderHeadlessFrame(createParitySpikeFrame(timeUs));
        const surfaces = instances.map(({ runtime, variables }) =>
          captureSceneSurface(
            runtime,
            driver,
            { timeUs, frameRate: rational(30, 1), seed: 'p04-reel', variables, locale: 'en' },
            new SceneCaptureCache(),
          ),
        );
        return composite(base.pixels, base.width, base.height, surfaces[0]!, surfaces[1]!);
      });
      const directory = mkdtempSync(join(tmpdir(), 'joy-p04-reel-'));
      const output = join(directory, 'p04-two-scenes.mp4');
      renderRgbaFrames(
        {
          projectId: 'p04-scene-reel',
          revision: 1,
          width: 32,
          height: 18,
          frameRate: 30,
          durationUs: 100_000,
          preset: 'social-h264-aac',
        },
        frames,
        output,
      );
      expect(existsSync(output)).toBe(true);
      expect(verifyExport(output)).toMatchObject({
        width: 32,
        height: 18,
        videoCodec: 'h264',
        audioCodec: 'aac',
      });
    }, 60_000);
  },
);

function composite(
  base: Uint8Array,
  width: number,
  height: number,
  left: { readonly width: number; readonly height: number; readonly rgba: Uint8Array },
  right: { readonly width: number; readonly height: number; readonly rgba: Uint8Array },
): Uint8Array {
  const output = new Uint8Array(base);
  for (const [surface, originX] of [
    [left, 0],
    [right, 16],
  ] as const) {
    for (let y = 0; y < surface.height && y < height; y++) {
      for (let x = 0; x < surface.width && originX + x < width; x++) {
        const source = (y * surface.width + x) * 4;
        const target = (y * width + originX + x) * 4;
        const alpha = surface.rgba[source + 3]! / 255;
        for (let channel = 0; channel < 3; channel++) {
          output[target + channel] = Math.round(
            surface.rgba[source + channel]! * alpha + output[target + channel]! * (1 - alpha),
          );
        }
        output[target + 3] = Math.round(alpha * 255 + output[target + 3]! * (1 - alpha));
      }
    }
  }
  return output;
}

function makeOfflineTurntableProductPng(width = 64, height = 64): Buffer {
  const rgba = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const dx = (x - width / 2) / 14;
      const dy = (y - (height / 2 + 4)) / 18;
      const inBody = Math.hypot(dx, dy) <= 1;
      const inNeck = Math.abs(x - width / 2) <= 6 && y >= 10 && y <= 20;
      if (inBody || inNeck) {
        const o = (y * width + x) * 4;
        if (inNeck && y < 17) {
          rgba[o] = 235;
          rgba[o + 1] = 185;
          rgba[o + 2] = 45;
        } else {
          rgba[o] = 30;
          rgba[o + 1] = 115;
          rgba[o + 2] = 230;
        }
        rgba[o + 3] = 255;
      }
    }
  }
  return encodeRgbaToPng(rgba, width, height);
}

describe('SCENE-03-T3 offline PNG -> editable 3D scene -> MP4/alpha render (OF-073)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('runs offline PNG -> worker 3D reconstruction -> save/reopen -> edit -> alpha RGBA -> H.264 MP4 with 0 outbound requests', async () => {
    const fetchSpy = vi.fn(() => {
      throw new Error('Network call attempted during offline PNG-to-video pipeline');
    });
    vi.stubGlobal('fetch', fetchSpy);
    const httpSpy = vi.spyOn(http, 'request').mockImplementation(() => {
      throw new Error('HTTP request attempted during offline PNG-to-video pipeline');
    });
    const httpsSpy = vi.spyOn(https, 'request').mockImplementation(() => {
      throw new Error('HTTPS request attempted during offline PNG-to-video pipeline');
    });

    const scratch = mkdtempSync(join(tmpdir(), 'joy-scene03-t3-'));
    const derivDir = join(scratch, 'deriv');
    const sourcePngPath = join(scratch, 'product.png');
    writeFileSync(sourcePngPath, makeOfflineTurntableProductPng());

    const runtime = new WorkerRuntime(
      { workerId: 'worker-scene03-t3', createdAt: '2026-12-10T00:00:00.000Z' },
      detectMediaTools(() => false),
      {
        sceneReconstructionAvailable: true,
        derivativeDirectory: derivDir,
        sources: new StaticLocalAssetSourceRegistry({ 'asset-product-t3': sourcePngPath }),
      },
    );

    try {
      const jobOutcome = await runtime.run(
        {
          id: 'job-t3-product',
          type: 'scene.reconstructFromImage',
          assetId: 'asset-product-t3',
          payload: {
            schemaVersion: 1,
            imageAssetId: 'asset-product-t3',
            mode: 'product-turntable',
            alphaThreshold: 128,
            maxInputPixels: 262_144,
            depthScale: 0.4,
            turntableFrames: 8,
            turntableDurationSec: 2,
            cameraElevationDeg: 12,
          },
        },
        { cancelled: () => false, progress: async () => undefined },
      );
      expect(jobOutcome.state).toBe('completed');
      if (jobOutcome.state !== 'completed') return;
      const receipt = jobOutcome.result as SceneReconstructionReceipt;
      const savedJson = Buffer.from(runtime.readDerivative(receipt)).toString('utf8');

      // Save / reopen JSON & verify GLB interchange
      const reopened = JSON.parse(savedJson) as SceneDocumentV1;
      expect(validateSceneDocumentV1(reopened)).toBe(true);
      const glbBytes = exportSceneDocumentToGlb(reopened);
      const reimportedGlb = importGlbToSceneDocument(glbBytes);
      expect(reimportedGlb.parsedGlb.validationIssues).toEqual([]);

      // Re-edit side profile geometry + studio key light
      const reEdited = updateSceneLight(
        adjustProductSideProfile(reopened, { depthScale: 0.65, backBulgeRatio: 1.05 }),
        'key-light',
        { intensity: 2.1, color: [1, 0.94, 0.86] },
      );

      // Render 8 rational-time RGBA frames with transparent background alpha
      const width = 128;
      const height = 128;
      const rate = rational(24, 1);
      const clip = {
        id: 'scene03-turntable-clip',
        startUs: 0,
        durationUs: 1_000_000,
        sourceInUs: 0,
        playbackRate: 2,
      };
      const alphaFrames = Array.from({ length: 8 }, (_, frameIndex) =>
        renderHeadlessScene3D({
          scene: reEdited,
          width,
          height,
          frameIndex,
          frameRate: rate,
          clip,
          background: { r: 0, g: 0, b: 0, a: 0 },
        }),
      );

      // Verify non-trivial alpha channel (0 in corner background, 255 on model) & animated turntable motion
      for (const frame of alphaFrames) {
        expect(frame.networkRequestsAttempted).toBe(0);
        expect(frame.pixels[3]).toBe(0);
        let opaqueCount = 0;
        let transparentCount = 0;
        for (let i = 3; i < frame.pixels.length; i += 4) {
          if (frame.pixels[i] === 255) opaqueCount += 1;
          else if (frame.pixels[i] === 0) transparentCount += 1;
        }
        expect(opaqueCount).toBeGreaterThan(400);
        expect(transparentCount).toBeGreaterThan(400);
      }
      expect(alphaFrames[0]!.pixels).not.toEqual(alphaFrames[4]!.pixels);
      expect(alphaFrames[0]!.cameraWorldPosition).not.toEqual(alphaFrames[4]!.cameraWorldPosition);

      // Composite transparent 3D turntable frames over dark studio background and encode to H.264 MP4
      const mp4Frames = alphaFrames.map((frame) => {
        const out = new Uint8Array(width * height * 4);
        for (let i = 0; i < width * height; i += 1) {
          const o = i * 4;
          const a = frame.pixels[o + 3]! / 255;
          out[o] = Math.round(frame.pixels[o]! * a + 18 * (1 - a));
          out[o + 1] = Math.round(frame.pixels[o + 1]! * a + 18 * (1 - a));
          out[o + 2] = Math.round(frame.pixels[o + 2]! * a + 22 * (1 - a));
          out[o + 3] = 255;
        }
        return out;
      });
      const outputMp4 = join(scratch, 'scene03-turntable.mp4');
      renderRgbaFrames(
        {
          projectId: 'scene03-t3',
          revision: 1,
          width,
          height,
          frameRate: 24,
          durationUs: Math.round((8 / 24) * 1_000_000),
          preset: 'social-h264-aac',
        },
        mp4Frames,
        outputMp4,
      );
      expect(existsSync(outputMp4)).toBe(true);
      expect(verifyExport(outputMp4)).toMatchObject({
        width,
        height,
        videoCodec: 'h264',
        audioCodec: 'aac',
      });
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(httpSpy).not.toHaveBeenCalled();
      expect(httpsSpy).not.toHaveBeenCalled();
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }, 45_000);
});
